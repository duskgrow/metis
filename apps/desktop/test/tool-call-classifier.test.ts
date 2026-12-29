import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { HostSessionEventsResponse } from "@metis/protocol/runtime";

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
          // Fall through to next extension.
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const {
  classifyDesktopToolKind,
  classifySlashCommandCategory,
  enrichToolCallFields,
  parseSlashCommandInvocation,
} = await import("../renderer/bridge/tool-call-classifier.ts");
const { buildStreamingToolViewPayload } = await import(
  "../renderer/bridge/partial-json-tool-extractor.ts"
);
const { diffRevisionKey } = await import("../renderer/bridge/dsh-normalizers.ts");
const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { applyMetisSessionEventsToDesktopState } = await import(
  "../renderer/bridge/runtime-events.ts"
);
const {
  applyToolResultToMessages,
  extractCommandRunInfo,
  extractContentText,
  normalizeCommandDoneEvent,
} = await import("../renderer/bridge/dsh-event-normalizers.ts");
const { applySessionEvent } = await import(
  "../renderer/bridge/electron-stream.ts"
);
const { upsertCommandReceiptMessage } = await import(
  "../renderer/bridge/slash-commands.ts"
);

function makeTestState(sessionId = "acp-agy-parent-1", provider = "acp:agy") {
  const state = buildInitialLiveSnapshot();
  state.hosts = [
    {
      id: "local",
      name: "本机",
      isLocal: true,
      status: "online",
      lifecycle: "active",
      endpoint: "127.0.0.1",
      projects: ["metis"],
      pendingCount: 0,
      runningCount: 1,
    },
  ];
  state.sessions = [
    {
      id: sessionId,
      title: "Phase 2 Parent",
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
      provider,
      engineLabel: provider.startsWith("acp:") ? "Antigravity" : "dsh",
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
    },
  ];
  state.activeSessionId = sessionId;
  return state;
}

test("classifyDesktopToolKind covers all 13 canonical kinds across DSH and ACP tool shapes", () => {
  const cases: ReadonlyArray<
    readonly [Parameters<typeof classifyDesktopToolKind>[0], string]
  > = [
    [{ name: "read_file" }, "read"],
    [{ name: "Read" }, "read"],
    [{ name: "default_api:view_file" }, "read"],
    [{ name: "edit_file" }, "edit"],
    [{ name: "apply_patch" }, "edit"],
    [{ name: "str_replace_editor" }, "edit"],
    [{ name: "Write" }, "edit"],
    [{ name: "custom", toolKind: "write" }, "edit"],
    [{ name: "delete_file" }, "delete"],
    [{ name: "rm" }, "delete"],
    [{ name: "custom", toolKind: "remove" }, "delete"],
    [{ name: "move_file" }, "move"],
    [{ name: "rename_file" }, "move"],
    [{ name: "custom", toolKind: "rename" }, "move"],
    [{ name: "grep_search" }, "search"],
    [{ name: "Glob" }, "search"],
    [{ name: "list_dir" }, "search"],
    [{ name: "fs_search" }, "search"],
    [{ name: "bash" }, "execute"],
    [{ name: "run_command" }, "execute"],
    [{ name: "exec_command" }, "execute"],
    [{ name: "custom", toolKind: "shell" }, "execute"],
    [{ name: "web_fetch" }, "fetch"],
    [{ name: "search_web" }, "fetch"],
    [{ name: "WebSearch" }, "fetch"],
    [{ name: "sequential_thinking" }, "think"],
    [{ name: "think" }, "think"],
    [{ name: "invoke_subagent" }, "subagent"],
    [{ name: "spawnAgent" }, "subagent"],
    [{ name: "Agent" }, "subagent"],
    [{ name: "Task" }, "subagent"],
    [{ name: "custom_call", isSubagent: true }, "subagent"],
    [{ name: "custom_call", delegatedChildSessionId: "sub-1" }, "subagent"],
    [{ name: "mcp__github__list_pull_requests" }, "mcp"],
    [{ name: "mcp:linear:search_issues" }, "mcp"],
    [{ name: "mcp/slack/post_message" }, "mcp"],
    [{ name: "query_db", mcpServer: "postgres" }, "mcp"],
    [{ name: "ask_user" }, "ask_user"],
    [{ name: "AskUserQuestion" }, "ask_user"],
    [{ name: "TodoWrite" }, "todo"],
    [{ name: "update_plan" }, "todo"],
    [{ name: "write_todos" }, "todo"],
    [{ name: "totally_custom_tool" }, "other"],
  ];

  for (const [input, expected] of cases) {
    assert.equal(
      classifyDesktopToolKind(input),
      expected,
      `Expected ${JSON.stringify(input)} -> ${expected}`,
    );
  }
});

test("enrichToolCallFields preserves Protocol v2 fields and extracts diff, locations, command, and MCP from DSH live WS raw inputs", () => {
  // 1. Server-provided Protocol v2 fields are preserved verbatim
  const serverEnriched = enrichToolCallFields({
    name: "edit_file",
    toolKind: "edit",
    locations: [{ path: "src/a.ts", line: 10, endLine: 20 }],
    diff: {
      path: "src/a.ts",
      before: "old\n",
      after: "new1\nnew2\n",
      added: 2,
      removed: 1,
    },
    command: "git diff",
    mcpServer: "srv",
    mcpTool: "op",
    rawInput: { file_path: "src/ignored.ts", old_string: "x", new_string: "y" },
  });
  assert.equal(serverEnriched.toolKind, "mcp"); // explicit mcpServer classifies as mcp
  assert.deepEqual(serverEnriched.locations, [
    { path: "src/a.ts", line: 10, endLine: 20 },
  ]);
  assert.equal(serverEnriched.diff?.added, 2);
  assert.equal(serverEnriched.diff?.removed, 1);
  assert.equal(serverEnriched.command, "git diff");
  assert.equal(serverEnriched.mcpServer, "srv");
  assert.equal(serverEnriched.mcpTool, "op");

  // 2. DSH live WS raw edit / apply_patch / str_replace_editor / write / bash / mcp extraction
  const extracted = extractContentText([
    {
      type: "tool-call",
      id: "tc-edit",
      name: "str_replace_editor",
      input: {
        path: "src/app.ts",
        old_str: "const x = 1;\nconst y = 2;\n",
        new_str: "const x = 1;\nconst y = 3;\nconst z = 4;\n",
      },
    },
    {
      type: "tool-call",
      id: "tc-patch",
      name: "apply_patch",
      arguments: {
        patch: [
          "*** Begin Patch",
          "*** Update File: packages/core/index.ts",
          "@@ -1,2 +1,3 @@",
          " export const a = 1",
          "-export const b = 2",
          "+export const b = 20",
          "+export const c = 30",
          "*** End Patch",
        ].join("\n"),
      },
    },
    {
      type: "tool-call",
      id: "tc-write",
      name: "write_file",
      input: {
        file_path: "docs/new.md",
        content: "# Title\nLine 2\nLine 3\n",
      },
    },
    {
      type: "tool-call",
      id: "tc-bash",
      name: "bash",
      input: { command: "corepack pnpm test" },
    },
    {
      type: "tool-call",
      id: "tc-mcp",
      name: "mcp__github__list_pull_requests",
      input: { repo: "metis" },
    },
    {
      type: "tool-call",
      id: "tc-sub",
      name: "subagent",
      input: { prompt: "Audit tests" },
    },
  ]);

  assert.equal(extracted.tools.length, 6);

  const [editTool, patchTool, writeTool, bashTool, mcpTool, subTool] =
    extracted.tools;
  assert.equal(editTool?.toolKind, "edit");
  assert.deepEqual(editTool?.locations, [{ path: "src/app.ts" }]);
  assert.equal(editTool?.diff?.path, "src/app.ts");
  assert.equal(editTool?.diff?.added, 2);
  assert.equal(editTool?.diff?.removed, 1);

  assert.equal(patchTool?.toolKind, "edit");
  assert.deepEqual(patchTool?.locations, [{ path: "packages/core/index.ts" }]);
  assert.equal(patchTool?.diff?.added, 2);
  assert.equal(patchTool?.diff?.removed, 1);
  assert.ok(patchTool?.diff?.unified?.includes("Update File: packages/core/index.ts"));

  assert.equal(writeTool?.toolKind, "edit");
  assert.deepEqual(writeTool?.locations, [{ path: "docs/new.md" }]);
  assert.equal(writeTool?.diff?.added, 3);
  assert.equal(writeTool?.diff?.removed, 0);

  assert.equal(bashTool?.toolKind, "execute");
  assert.equal(bashTool?.command, "corepack pnpm test");

  assert.equal(mcpTool?.toolKind, "mcp");
  assert.equal(mcpTool?.mcpServer, "github");
  assert.equal(mcpTool?.mcpTool, "list_pull_requests");

  assert.equal(subTool?.toolKind, "subagent");

  // 3. DSH tool/result attaches meta.childSessionId / meta.isSubagent cleanly
  const msgs = [
    {
      id: "m-1",
      seq: 1,
      role: "assistant" as const,
      content: "",
      timestamp: "10:00",
      blocks: extracted.blocks,
      toolCalls: extracted.tools.map((t) => ({ ...t })),
      tools: extracted.tools.map((t) => ({ ...t })),
    },
  ];
  const applied = applyToolResultToMessages(msgs, {
    type: "tool/result",
    data: {
      toolCallId: "tc-sub",
      content: "Subagent finished",
      isError: false,
      meta: {
        isSubagent: true,
        childSessionId: "dsh-child-99",
      },
    },
  });
  assert.equal(applied, true);
  const patchedSub = msgs[0]?.toolCalls?.find((t) => t.id === "tc-sub");
  assert.equal(patchedSub?.status, "done");
  assert.equal(patchedSub?.toolKind, "subagent");
  assert.equal(patchedSub?.delegatedChildSessionId, "dsh-child-99");
  assert.equal(patchedSub?.subagentSessionId, "dsh-child-99");

  // 4. DSH live WS `applySessionEvent` handles standalone `tool/call` and `tool-call-delta`
  const dshState = makeTestState("dsh-sess-1", "deepseek");
  applySessionEvent(
    dshState,
    "dsh-sess-1",
    {
      type: "tool/call",
      data: {
        callId: "dsh-tc-1",
        name: "edit_file",
        arguments: {
          path: "src/live.ts",
          old_string: "a\n",
          new_string: "a\nb\n",
        },
        meta: { parentToolCallId: "p-1" },
      },
    },
    1,
  );
  const liveTool = dshState.messagesBySession["dsh-sess-1"]?.[0]?.toolCalls?.[0];
  assert.equal(liveTool?.toolKind, "edit");
  assert.deepEqual(liveTool?.locations, [{ path: "src/live.ts" }]);
  assert.equal(liveTool?.diff?.added, 1);
  assert.equal(liveTool?.diff?.removed, 0);
  assert.equal(liveTool?.parentToolCallId, "p-1");
});

test("child-originated tools on parent stream produce 0 flat rows and accurate idempotent subagentProgress", () => {
  const parentId = "acp-agy-parent-1";
  const childId = "acp-agy-sub-child-1";
  const state = makeTestState(parentId, "acp:agy");

  const batch1: HostSessionEventsResponse = {
    sessionId: parentId,
    protocol: "acp",
    lastSeq: 12,
    hasMore: false,
    state: "running",
    events: [
      {
        seq: 1,
        sessionId: parentId,
        protocol: "acp",
        timestampMs: 1_000,
        kind: "tool_call",
        callId: "tc-delegate-1",
        name: "invoke_subagent",
        toolKind: "subagent",
        summary: "Codebase Researcher",
        status: "running",
        isSubagent: true,
        delegatedChildSessionId: childId,
        childSessionId: childId,
      },
      // 5 child tools arriving on parent stream (with duplicate streaming running -> done transitions)
      {
        seq: 2,
        sessionId: parentId,
        protocol: "acp",
        timestampMs: 1_100,
        kind: "tool_call",
        callId: "child-1:call_1",
        name: "read_file",
        toolKind: "read",
        summary: "Read runtime.ts",
        status: "running",
        isSubagent: false,
        originChildSessionId: childId,
        childSessionId: childId,
      },
      {
        seq: 3,
        sessionId: parentId,
        protocol: "acp",
        timestampMs: 1_150,
        kind: "tool_call",
        callId: "child-1:call_1",
        name: "read_file",
        toolKind: "read",
        summary: "Read runtime.ts",
        status: "running",
        isSubagent: false,
        originChildSessionId: childId,
      },
      {
        seq: 4,
        sessionId: parentId,
        protocol: "acp",
        timestampMs: 1_250,
        kind: "tool_call",
        callId: "child-1:call_1",
        name: "tool",
        status: "done",
        isSubagent: false,
        originChildSessionId: childId,
      },
      {
        seq: 5,
        sessionId: parentId,
        protocol: "acp",
        timestampMs: 1_300,
        kind: "tool_call",
        callId: "child-1:call_2",
        name: "grep_search",
        summary: "Search MetisToolKind",
        status: "running",
        isSubagent: false,
        originChildSessionId: childId,
      },
      {
        seq: 6,
        sessionId: parentId,
        protocol: "acp",
        timestampMs: 1_400,
        kind: "tool_call",
        callId: "child-1:call_2",
        name: "grep_search",
        summary: "Search MetisToolKind",
        status: "done",
        isSubagent: false,
        originChildSessionId: childId,
      },
      {
        seq: 7,
        sessionId: parentId,
        protocol: "acp",
        timestampMs: 1_500,
        kind: "tool_call",
        callId: "child-1:call_3",
        name: "edit_file",
        summary: "Edit runtime-client.ts",
        status: "done",
        isSubagent: false,
        originChildSessionId: childId,
      },
      {
        seq: 8,
        sessionId: parentId,
        protocol: "acp",
        timestampMs: 1_600,
        kind: "tool_call",
        callId: "child-1:call_4",
        name: "bash",
        summary: "pnpm test",
        status: "error",
        isSubagent: false,
        originChildSessionId: childId,
      },
      {
        seq: 9,
        sessionId: parentId,
        protocol: "acp",
        timestampMs: 1_700,
        kind: "tool_call",
        callId: "child-1:call_5",
        name: "read_file",
        summary: "Read test output",
        status: "running",
        isSubagent: false,
        originChildSessionId: childId,
      },
    ],
  };

  applyMetisSessionEventsToDesktopState(state, "local", batch1);

  const msgs = state.messagesBySession[parentId] ?? [];
  assert.equal(msgs.length, 1);
  const toolBlock = msgs[0]?.blocks?.find((b) => b.kind === "tools");
  assert.ok(toolBlock && toolBlock.kind === "tools");
  // Zero flat parent tool rows leaked — ONLY the 1 parent delegation item!
  assert.equal(toolBlock.tools.length, 1);
  assert.equal(msgs[0]?.toolCalls?.length, 1);
  assert.equal(msgs[0]?.tools?.length, 1);

  const delegation = toolBlock.tools[0]!;
  assert.equal(delegation.id, "tc-delegate-1");
  assert.equal(delegation.delegatedChildSessionId, childId);
  assert.equal(delegation.subagentSessionId, childId);
  assert.ok(delegation.subagentProgress);
  assert.equal(delegation.subagentProgress.totalSteps, 5);
  assert.equal(delegation.subagentProgress.completedSteps, 3);
  assert.equal(delegation.subagentProgress.failedSteps, 1);
  assert.equal(delegation.subagentProgress.runningSteps, 1);
  assert.equal(delegation.subagentProgress.activeAction, "Read test output");
  assert.equal(delegation.subagentProgress.latestSummary, "Read test output");
  assert.equal(delegation.subagentProgress.lastUpdatedMs, 1_700);
  assert.equal(delegation.subagentProgress.recentSteps.length, 5);
  // First step preserved original name/toolKind/durationMs despite generic "tool" done update
  assert.equal(delegation.subagentProgress.recentSteps[0]?.name, "read_file");
  assert.equal(delegation.subagentProgress.recentSteps[0]?.toolKind, "read");
  assert.equal(delegation.subagentProgress.recentSteps[0]?.durationMs, 150);

  // Settle step 5 -> done, then add 10 more steps to verify recentSteps 12-item cap + no double counting
  const moreEvents = [
    {
      seq: 13,
      sessionId: parentId,
      protocol: "acp" as const,
      timestampMs: 1_800,
      kind: "tool_call" as const,
      callId: "child-1:call_5",
      name: "read_file",
      summary: "Read test output",
      status: "done" as const,
      isSubagent: false,
      originChildSessionId: childId,
    },
    ...Array.from({ length: 10 }, (_, idx) => ({
      seq: 14 + idx,
      sessionId: parentId,
      protocol: "acp" as const,
      timestampMs: 2_000 + idx * 100,
      kind: "tool_call" as const,
      callId: `child-1:extra_${idx + 1}`,
      name: "read_file",
      summary: `Step ${idx + 6}`,
      status: "done" as const,
      isSubagent: false,
      originChildSessionId: childId,
    })),
    // Duplicate done replay for evicted step 1 must NOT double-count totalSteps!
    {
      seq: 24,
      sessionId: parentId,
      protocol: "acp" as const,
      timestampMs: 3_500,
      kind: "tool_call" as const,
      callId: "child-1:call_1",
      name: "read_file",
      summary: "Read runtime.ts",
      status: "done" as const,
      isSubagent: false,
      originChildSessionId: childId,
    },
  ];
  applyMetisSessionEventsToDesktopState(state, "local", {
    sessionId: parentId,
    protocol: "acp",
    lastSeq: 24,
    hasMore: false,
    events: moreEvents,
  });

  const updated = state.messagesBySession[parentId]?.[0]?.toolCalls?.[0];
  assert.equal(updated?.subagentProgress?.totalSteps, 15);
  assert.equal(updated?.subagentProgress?.completedSteps, 14);
  assert.equal(updated?.subagentProgress?.failedSteps, 1);
  assert.equal(updated?.subagentProgress?.runningSteps, 0);
  assert.equal(updated?.subagentProgress?.activeAction, undefined);
  assert.equal(updated?.subagentProgress?.recentSteps.length, 12);
});

test("synthetic-first then real-delegation upgrades in place with zero duplicate delegation cards", () => {
  // Scenario A: child tool arrives BEFORE any delegation card exists
  const parentId = "acp-agy-parent-syn";
  const childId = "acp-agy-sub-early";
  const stateA = makeTestState(parentId, "acp:agy");

  applyMetisSessionEventsToDesktopState(stateA, "local", {
    sessionId: parentId,
    protocol: "acp",
    lastSeq: 2,
    hasMore: false,
    events: [
      {
        seq: 1,
        sessionId: parentId,
        protocol: "acp",
        timestampMs: 5_000,
        kind: "tool_call",
        callId: "early:c1",
        name: "read_file",
        summary: "Read A",
        status: "running",
        isSubagent: false,
        originChildSessionId: childId,
      },
      {
        seq: 2,
        sessionId: parentId,
        protocol: "acp",
        timestampMs: 5_100,
        kind: "tool_call",
        callId: "early:c2",
        name: "grep",
        summary: "Search B",
        status: "done",
        isSubagent: false,
        originChildSessionId: childId,
      },
    ],
  });

  const syntheticTools = stateA.messagesBySession[parentId]?.[0]?.toolCalls ?? [];
  assert.equal(syntheticTools.length, 1);
  assert.equal(syntheticTools[0]?.id, `subagent:${childId}`);
  assert.equal(syntheticTools[0]?.name, "subagent");
  assert.equal(syntheticTools[0]?.toolKind, "subagent");
  assert.equal(syntheticTools[0]?.summary, "子代理执行中");
  assert.equal(syntheticTools[0]?.delegatedChildSessionId, childId);
  assert.equal(syntheticTools[0]?.subagentSessionId, childId);
  assert.equal(syntheticTools[0]?.subagentProgress?.totalSteps, 2);
  assert.equal(syntheticTools[0]?.subagentProgress?.runningSteps, 1);
  assert.equal(syntheticTools[0]?.subagentProgress?.completedSteps, 1);

  // Real delegation card arrives next -> upgrades synthetic card in-place!
  applyMetisSessionEventsToDesktopState(stateA, "local", {
    sessionId: parentId,
    protocol: "acp",
    lastSeq: 4,
    hasMore: false,
    events: [
      {
        seq: 3,
        sessionId: parentId,
        protocol: "acp",
        timestampMs: 5_200,
        kind: "tool_call",
        callId: "tc-real-delegate",
        name: "invoke_subagent",
        summary: "Run invoke_subagent",
        status: "running",
        rawInput: { Role: "Deep Auditor", TypeName: "research" },
        isSubagent: true,
        delegatedChildSessionId: childId,
        childSessionId: childId,
      },
      {
        seq: 4,
        sessionId: parentId,
        protocol: "acp",
        timestampMs: 5_300,
        kind: "tool_call",
        callId: "early:c1",
        name: "read_file",
        summary: "Read A",
        status: "done",
        isSubagent: false,
        originChildSessionId: childId,
      },
    ],
  });

  const msgA = stateA.messagesBySession[parentId]?.[0];
  const blockA = msgA?.blocks?.find((b) => b.kind === "tools");
  assert.ok(blockA && blockA.kind === "tools");
  assert.equal(blockA.tools.length, 1);
  assert.equal(msgA?.toolCalls?.length, 1);
  assert.equal(blockA.tools[0]?.id, "tc-real-delegate");
  assert.equal(blockA.tools[0]?.name, "invoke_subagent");
  assert.equal(blockA.tools[0]?.summary, "Deep Auditor (research)");
  assert.equal(blockA.tools[0]?.delegatedChildSessionId, childId);
  assert.equal(blockA.tools[0]?.subagentSessionId, childId);
  assert.equal(blockA.tools[0]?.subagentProgress?.totalSteps, 2);
  assert.equal(blockA.tools[0]?.subagentProgress?.completedSteps, 2);
  assert.equal(blockA.tools[0]?.subagentProgress?.runningSteps, 0);

  // Scenario B: unbound real delegation arrives first, then child tool creates synthetic card,
  // then real delegation binds delegatedChildSessionId -> synthetic card absorbed with zero duplicates!
  const stateB = makeTestState(parentId, "acp:agy");
  applyMetisSessionEventsToDesktopState(stateB, "local", {
    sessionId: parentId,
    protocol: "acp",
    lastSeq: 3,
    hasMore: false,
    events: [
      {
        seq: 1,
        sessionId: parentId,
        protocol: "acp",
        timestampMs: 6_000,
        kind: "tool_call",
        callId: "tc-real-unbound",
        name: "invoke_subagent",
        summary: "Researcher",
        status: "running",
        isSubagent: true,
      },
      {
        seq: 2,
        sessionId: parentId,
        protocol: "acp",
        timestampMs: 6_100,
        kind: "tool_call",
        callId: "late:c1",
        name: "read_file",
        summary: "Read spec",
        status: "done",
        isSubagent: false,
        originChildSessionId: childId,
      },
      {
        seq: 3,
        sessionId: parentId,
        protocol: "acp",
        timestampMs: 6_300,
        kind: "tool_call",
        callId: "tc-real-unbound",
        name: "invoke_subagent",
        status: "done",
        isSubagent: true,
        delegatedChildSessionId: childId,
      },
    ],
  });

  const msgB = stateB.messagesBySession[parentId]?.[0];
  const blockB = msgB?.blocks?.find((b) => b.kind === "tools");
  assert.ok(blockB && blockB.kind === "tools");
  assert.equal(blockB.tools.length, 1);
  assert.equal(msgB?.toolCalls?.length, 1);
  assert.equal(blockB.tools[0]?.id, "tc-real-unbound");
  assert.equal(blockB.tools[0]?.delegatedChildSessionId, childId);
  assert.equal(blockB.tools[0]?.subagentProgress?.totalSteps, 1);
  assert.equal(blockB.tools[0]?.subagentProgress?.completedSteps, 1);
});

test("Claude Code parentToolCallId nests child tools into subagentProgress and nestedToolCalls without leaking flat rows", () => {
  const parentId = "acp-claude-1";
  const state = makeTestState(parentId, "acp:claude");

  applyMetisSessionEventsToDesktopState(state, "local", {
    sessionId: parentId,
    protocol: "acp",
    lastSeq: 5,
    hasMore: false,
    events: [
      {
        seq: 1,
        sessionId: parentId,
        protocol: "acp",
        timestampMs: 10_000,
        kind: "tool_call",
        callId: "toolu_agent_1",
        name: "Agent",
        toolKind: "subagent",
        summary: "Audit bridge types",
        status: "running",
        isSubagent: true,
      },
      {
        seq: 2,
        sessionId: parentId,
        protocol: "acp",
        timestampMs: 10_100,
        kind: "tool_call",
        callId: "toolu_child_read",
        name: "Read",
        toolKind: "read",
        summary: "Read types.ts",
        status: "running",
        parentToolCallId: "toolu_agent_1",
        locations: [{ path: "apps/desktop/renderer/bridge/types.ts", line: 1 }],
      },
      {
        seq: 3,
        sessionId: parentId,
        protocol: "acp",
        timestampMs: 10_250,
        kind: "tool_call",
        callId: "toolu_child_read",
        name: "Read",
        status: "done",
        outputPreview: "export interface ToolCallItem...",
        // Intentionally omit parentToolCallId on update to verify callId parent tracking
      },
      {
        seq: 4,
        sessionId: parentId,
        protocol: "acp",
        timestampMs: 10_300,
        kind: "tool_call",
        callId: "toolu_child_bash",
        name: "Bash",
        toolKind: "execute",
        summary: "Run typecheck",
        command: "corepack pnpm typecheck",
        status: "done",
        parentToolCallId: "toolu_agent_1",
      },
    ],
  });

  const msg = state.messagesBySession[parentId]?.[0];
  const toolBlock = msg?.blocks?.find((b) => b.kind === "tools");
  assert.ok(toolBlock && toolBlock.kind === "tools");
  assert.equal(toolBlock.tools.length, 1);

  const agentTool = toolBlock.tools[0]!;
  assert.equal(agentTool.id, "toolu_agent_1");
  assert.equal(agentTool.subagentProgress?.totalSteps, 2);
  assert.equal(agentTool.subagentProgress?.completedSteps, 2);
  assert.equal(agentTool.subagentProgress?.runningSteps, 0);
  assert.equal(agentTool.nestedToolCalls?.length, 2);

  const nestedRead = agentTool.nestedToolCalls?.[0];
  assert.equal(nestedRead?.id, "toolu_child_read");
  assert.equal(nestedRead?.status, "done");
  assert.equal(nestedRead?.toolKind, "read");
  assert.equal(nestedRead?.durationMs, 150);
  assert.deepEqual(nestedRead?.locations, [
    { path: "apps/desktop/renderer/bridge/types.ts", line: 1 },
  ]);
  assert.equal(nestedRead?.outputPreview, "export interface ToolCallItem...");

  const nestedBash = agentTool.nestedToolCalls?.[1];
  assert.equal(nestedBash?.id, "toolu_child_bash");
  assert.equal(nestedBash?.toolKind, "execute");
  assert.equal(nestedBash?.command, "corepack pnpm typecheck");

  // Cap nestedToolCalls at 24
  applyMetisSessionEventsToDesktopState(state, "local", {
    sessionId: parentId,
    protocol: "acp",
    lastSeq: 35,
    hasMore: false,
    events: Array.from({ length: 26 }, (_, idx) => ({
      seq: 6 + idx,
      sessionId: parentId,
      protocol: "acp" as const,
      timestampMs: 11_000 + idx * 10,
      kind: "tool_call" as const,
      callId: `toolu_nested_extra_${idx + 1}`,
      name: "Read",
      summary: `Extra ${idx + 1}`,
      status: "done" as const,
      parentToolCallId: "toolu_agent_1",
    })),
  });

  const cappedAgent = state.messagesBySession[parentId]?.[0]?.toolCalls?.[0];
  assert.equal(cappedAgent?.nestedToolCalls?.length, 24);
  assert.equal(cappedAgent?.subagentProgress?.recentSteps.length, 12);
  assert.equal(cappedAgent?.subagentProgress?.totalSteps, 28);
});

test("slash command category classification and receipt unification across ACP, DSH, and optimistic paths", () => {
  for (const cmd of [
    "compact",
    "/compact",
    "clear",
    "model",
    "permission",
    "plan",
    "rewind",
    "mode",
    "effort",
    "reset",
    "new",
    "rename",
    "archive",
    "计划",
    "压缩",
    "模型",
    "权限",
  ]) {
    assert.equal(
      classifySlashCommandCategory(cmd),
      "mutation",
      `Expected ${cmd} to be mutation`,
    );
  }

  for (const cmd of [
    "status",
    "/status",
    "help",
    "usage",
    "artifact",
    "context",
    "cost",
    "doctor",
    "tools",
    "skills",
    "状态",
    "产物",
  ]) {
    assert.equal(
      classifySlashCommandCategory(cmd),
      "query",
      `Expected ${cmd} to be query`,
    );
  }

  assert.deepEqual(parseSlashCommandInvocation("/model gpt-5 high"), {
    commandName: "model",
    commandArgs: "gpt-5 high",
    commandCategory: "mutation",
  });
  assert.deepEqual(parseSlashCommandInvocation("/status"), {
    commandName: "status",
    commandCategory: "query",
  });
  assert.deepEqual(parseSlashCommandInvocation("  /artifact   plan.md "), {
    commandName: "artifact",
    commandArgs: "plan.md",
    commandCategory: "query",
  });

  // ACP runtime-events command_receipt populates commandName, commandArgs, commandCategory
  const acpState = makeTestState("acp-cmd-1", "acp:claude");
  applyMetisSessionEventsToDesktopState(acpState, "local", {
    sessionId: "acp-cmd-1",
    protocol: "acp",
    lastSeq: 2,
    hasMore: false,
    events: [
      {
        seq: 1,
        sessionId: "acp-cmd-1",
        protocol: "acp",
        timestampMs: 20_000,
        kind: "command_receipt",
        commandId: "c-1",
        name: "permission",
        commandArgs: "auto-edit",
        commandCategory: "mutation",
        status: "success",
        text: "Switched permission mode",
      },
      {
        seq: 2,
        sessionId: "acp-cmd-1",
        protocol: "acp",
        timestampMs: 20_100,
        kind: "command_receipt",
        commandId: "c-2",
        name: "status",
        status: "success",
        text: "Healthy",
      },
    ],
  });
  const acpMsgs = acpState.messagesBySession["acp-cmd-1"] ?? [];
  assert.equal(acpMsgs[0]?.receipt?.commandName, "permission");
  assert.equal(acpMsgs[0]?.receipt?.commandArgs, "auto-edit");
  assert.equal(acpMsgs[0]?.receipt?.commandCategory, "mutation");
  assert.equal(acpMsgs[1]?.receipt?.commandName, "status");
  assert.equal(acpMsgs[1]?.receipt?.commandArgs, undefined);
  assert.equal(acpMsgs[1]?.receipt?.commandCategory, "query");

  // DSH command/run + command/done populates commandName, commandArgs, commandCategory
  const runInfo = extractCommandRunInfo({
    type: "command/run",
    data: { commandId: "dsh-c-1", name: "/model", args: "deepseek-reasoner high" },
  });
  assert.ok(runInfo);
  const dshReceiptMsg = normalizeCommandDoneEvent(
    {
      seq: 5,
      type: "command/done",
      data: { commandId: "dsh-c-1", kind: "success", text: "Model updated" },
    },
    5,
    runInfo,
    "本机",
    "/work/metis",
  );
  assert.equal(dshReceiptMsg?.receipt?.commandName, "model");
  assert.equal(dshReceiptMsg?.receipt?.commandArgs, "deepseek-reasoner high");
  assert.equal(dshReceiptMsg?.receipt?.commandCategory, "mutation");

  // Optimistic /plan merged with authoritative /permission keeps commandName/commandArgs/commandCategory
  const list = [
    {
      id: "cmd-opt-100",
      seq: 1,
      role: "assistant" as const,
      content: "已退出计划模式",
      timestamp: "10:00",
      createdAt: 1000,
      receipt: {
        kind: "command" as const,
        decision: "success",
        status: "success" as const,
        title: "/plan",
        detail: "已退出计划模式",
        hostLabel: "本机",
        commandName: "plan",
        commandArgs: "off",
        commandCategory: "mutation" as const,
        commandLine: "/plan off",
      },
    },
  ];
  upsertCommandReceiptMessage(list, {
    id: "cmd-auth-100",
    seq: 2,
    role: "assistant",
    content: "权限模式已切换为 default",
    timestamp: "10:00",
    createdAt: 1200,
    receipt: {
      kind: "command",
      decision: "success",
      status: "success",
      title: "/permission",
      detail: "权限模式已切换为 default",
      hostLabel: "本机",
      commandId: "auth-100",
      commandName: "permission",
      commandLine: "/permission default",
    },
  });
  assert.equal(list.length, 1);
  assert.equal(list[0]?.id, "cmd-auth-100");
  assert.equal(list[0]?.receipt?.commandName, "plan");
  assert.equal(list[0]?.receipt?.commandArgs, "off");
  assert.equal(list[0]?.receipt?.commandCategory, "mutation");
});

test("Wave 2B: call_mcp_tool unwrapping, mcp_<server>_<tool> disambiguation, toolSummary stripping, and semantic gating", () => {
  // 1. Lazy call_mcp_tool generic 3rd-party call: unwraps Arguments, strips toolSummary, extracts brief
  const lazyGeneric = enrichToolCallFields({
    name: "call_mcp_tool",
    toolKind: "execute",
    summary: "call_mcp_tool",
    rawInput: {
      ServerName: "probe_mcp",
      ToolName: "echo",
      Arguments: { message: "hello world", toolSummary: "Inner summary" },
      toolSummary: "Echo greeting via probe_mcp",
    },
    outputPreview: '{"echoed":"hello world"}',
    status: "done",
    knownMcpServers: ["probe_mcp"],
  });
  assert.equal(lazyGeneric.toolKind, "mcp");
  assert.equal(lazyGeneric.mcpServer, "probe_mcp");
  assert.equal(lazyGeneric.mcpTool, "echo");
  assert.equal(lazyGeneric.mcpSemanticKind, undefined);
  assert.equal(lazyGeneric.brief, "Echo greeting via probe_mcp");
  assert.equal(lazyGeneric.viewPayload?.kind, "mcp");
  if (lazyGeneric.viewPayload?.kind === "mcp") {
    assert.equal(lazyGeneric.viewPayload.server, "probe_mcp");
    assert.equal(lazyGeneric.viewPayload.tool, "echo");
    assert.deepEqual(lazyGeneric.viewPayload.args, { message: "hello world" });
    assert.equal("toolSummary" in (lazyGeneric.viewPayload.args ?? {}), false);
    assert.equal("ServerName" in (lazyGeneric.viewPayload.args ?? {}), false);
  }

  // 2. Underscore disambiguation for mcp_probe_mcp_echo with knownMcpServers
  const disambiguated = enrichToolCallFields({
    name: "mcp_probe_mcp_echo",
    rawInput: { text: "ping", toolSummary: "Ping probe server" },
    knownMcpServers: ["probe_mcp"],
  });
  assert.equal(disambiguated.toolKind, "mcp");
  assert.equal(disambiguated.mcpServer, "probe_mcp");
  assert.equal(disambiguated.mcpTool, "echo");
  assert.equal(disambiguated.mcpSemanticKind, undefined);
  assert.equal(disambiguated.brief, "Ping probe server");
  assert.equal(disambiguated.viewPayload?.kind, "mcp");
  if (disambiguated.viewPayload?.kind === "mcp") {
    assert.equal(disambiguated.viewPayload.server, "probe_mcp");
    assert.equal(disambiguated.viewPayload.tool, "echo");
    assert.deepEqual(disambiguated.viewPayload.args, { text: "ping" });
  }

  // 3. Built-in metis-work canonicalization & richness-gated fallback to MCP payload
  const workQuery = enrichToolCallFields({
    name: "mcp_metis_work_work_query",
    rawInput: { scope: "active", limit: 10, toolSummary: "List active work" },
    outputPreview: '{"items":[{"id":"w1"}]}',
    status: "done",
  });
  assert.equal(workQuery.toolKind, "mcp");
  assert.equal(workQuery.mcpServer, "metis-work");
  assert.equal(workQuery.mcpTool, "work_query");
  assert.equal(workQuery.mcpSemanticKind, "read");
  assert.equal(workQuery.brief, "List active work");
  // No file path -> stays on rich-gated fallback kind: "mcp"
  assert.equal(workQuery.viewPayload?.kind, "mcp");
  if (workQuery.viewPayload?.kind === "mcp") {
    assert.equal(workQuery.viewPayload.server, "metis-work");
    assert.equal(workQuery.viewPayload.tool, "work_query");
    assert.deepEqual(workQuery.viewPayload.args, { scope: "active", limit: 10 });
  }

  const workRecall = enrichToolCallFields({
    name: "mcp_metis_work_work_recall",
    rawInput: { query: "auth flow" },
    outputPreview: '{"entries":[{"id":"e1","summary":"Auth summary"}]}',
    status: "done",
  });
  assert.equal(workRecall.toolKind, "mcp");
  assert.equal(workRecall.mcpServer, "metis-work");
  assert.equal(workRecall.mcpTool, "work_recall");
  assert.equal(workRecall.mcpSemanticKind, "search");
  // Non-grep JSON output with 0 file groups -> stays on MCP viewPayload
  assert.equal(workRecall.viewPayload?.kind, "mcp");

  // 3b. Bare DSH work_* tools normalize to built-in metis-work and never project to file/diff views,
  //     while explicit foreign mcpServer with bare name `work_query` stays strictly isolated!
  const bareWorkMutate = enrichToolCallFields({
    name: "work_mutate",
    rawInput: {
      op: "update",
      workId: "wrk_1",
      path: "src/app.ts",
      before: "old",
      after: "new",
    },
    outputPreview: JSON.stringify({ work: { id: "wrk_1", title: "Bare DSH", status: "active" } }),
    status: "done",
  });
  assert.equal(bareWorkMutate.toolKind, "mcp");
  assert.equal(bareWorkMutate.mcpServer, "metis-work");
  assert.equal(bareWorkMutate.mcpTool, "work_mutate");
  assert.equal(bareWorkMutate.diff, undefined);
  assert.equal(bareWorkMutate.viewPayload?.kind, "mcp");
  if (bareWorkMutate.viewPayload?.kind === "mcp") {
    assert.equal(bareWorkMutate.viewPayload.server, "metis-work");
    assert.equal(bareWorkMutate.viewPayload.tool, "work_mutate");
  }

  const foreignBareWork = enrichToolCallFields({
    name: "work_query",
    mcpServer: "foreign",
    rawInput: { op: "show" },
    status: "done",
  });
  assert.equal(foreignBareWork.mcpServer, "foreign");

  // 4. Semantically upgraded call_mcp_tool read_file, edit_file, write_file, run_command
  const mcpRead = enrichToolCallFields({
    name: "call_mcp_tool",
    rawInput: JSON.stringify({
      ServerName: "fs",
      ToolName: "read_file",
      Arguments: { path: "src/index.ts", start_line: 1, end_line: 2 },
      toolSummary: "Read index.ts",
    }),
    outputPreview: "1→export const a = 1;\n2→export const b = 2;",
    status: "done",
  });
  assert.equal(mcpRead.toolKind, "mcp");
  assert.equal(mcpRead.mcpServer, "fs");
  assert.equal(mcpRead.mcpTool, "read_file");
  assert.equal(mcpRead.mcpSemanticKind, "read");
  assert.equal(mcpRead.brief, "Read index.ts");
  assert.deepEqual(mcpRead.locations, [{ path: "src/index.ts", line: 1, endLine: 2 }]);
  assert.equal(mcpRead.viewPayload?.kind, "read");
  if (mcpRead.viewPayload?.kind === "read") {
    assert.equal(mcpRead.viewPayload.path, "src/index.ts");
    assert.equal(mcpRead.viewPayload.content, "export const a = 1;\nexport const b = 2;");
  }

  const mcpEdit = enrichToolCallFields({
    name: "call_mcp_tool",
    rawInput: {
      ServerName: "fs",
      ToolName: "edit_file",
      Arguments: {
        path: "src/app.ts",
        old_string: "const v = 1;\n",
        new_string: "const v = 2;\nconst w = 3;\n",
      },
      toolSummary: "Update version in app.ts",
    },
    status: "done",
  });
  assert.equal(mcpEdit.toolKind, "mcp");
  assert.equal(mcpEdit.mcpServer, "fs");
  assert.equal(mcpEdit.mcpTool, "edit_file");
  assert.equal(mcpEdit.mcpSemanticKind, "edit");
  assert.equal(mcpEdit.diff?.path, "src/app.ts");
  assert.equal(mcpEdit.diff?.added, 2);
  assert.equal(mcpEdit.diff?.removed, 1);
  assert.equal(mcpEdit.viewPayload?.kind, "edit");

  const mcpExec = enrichToolCallFields({
    name: "call_mcp_tool",
    rawInput: {
      ServerName: "sh",
      ToolName: "run_command",
      Arguments: { command: "pnpm --filter @metis/desktop test" },
      toolSummary: "Run desktop tests",
    },
    outputPreview: "PASS 100%",
    status: "done",
  });
  assert.equal(mcpExec.toolKind, "mcp");
  assert.equal(mcpExec.mcpServer, "sh");
  assert.equal(mcpExec.mcpTool, "run_command");
  assert.equal(mcpExec.mcpSemanticKind, "execute");
  assert.equal(mcpExec.command, "pnpm --filter @metis/desktop test");
  assert.equal(mcpExec.viewPayload?.kind, "execute");
  if (mcpExec.viewPayload?.kind === "execute") {
    assert.equal(mcpExec.viewPayload.command, "pnpm --filter @metis/desktop test");
    assert.equal(mcpExec.viewPayload.brief, "Run desktop tests");
    assert.equal(mcpExec.viewPayload.combined, "PASS 100%");
  }
});

test("Wave 2B: runtime-events and electron-stream derive knownMcpServers, preserve mcpSemanticKind, and avoid false diff refreshes on read-only MCP calls", () => {
  const sessionId = "acp-mcp-sess-1";
  const state = makeTestState(sessionId, "acp:agy");
  state.mcpCatalogByNode = {
    local: {
      servers: [{ name: "probe_mcp", transport: "stdio", enabled: true }],
      engines: {},
    },
  };
  const diffKey = diffRevisionKey("local", "/work/metis");

  // 1. Read-only call_mcp_tool (read_file) & underscore-named mcp_probe_mcp_echo do NOT bump diffRevision
  applyMetisSessionEventsToDesktopState(state, "local", {
    sessionId,
    protocol: "acp",
    lastSeq: 2,
    hasMore: false,
    events: [
      {
        seq: 1,
        sessionId,
        protocol: "acp",
        timestampMs: 1_000,
        kind: "tool_call",
        callId: "mcp-ro-1",
        name: "call_mcp_tool",
        toolKind: "execute",
        summary: "call_mcp_tool",
        rawInput: {
          ServerName: "fs",
          ToolName: "read_file",
          Arguments: { path: "src/readme.md" },
          toolSummary: "Read readme",
        },
        outputPreview: "# Hello",
        status: "done",
      },
      {
        seq: 2,
        sessionId,
        protocol: "acp",
        timestampMs: 1_100,
        kind: "tool_call",
        callId: "mcp-probe-1",
        name: "mcp_probe_mcp_echo",
        summary: "mcp_probe_mcp_echo",
        rawInput: { message: "hi", toolSummary: "Echo hi" },
        outputPreview: "hi",
        status: "done",
      },
    ],
  });

  const acpTools = state.messagesBySession[sessionId]?.[0]?.toolCalls ?? [];
  assert.equal(acpTools.length, 2);
  assert.equal(acpTools[0]?.toolKind, "mcp");
  assert.equal(acpTools[0]?.mcpServer, "fs");
  assert.equal(acpTools[0]?.mcpTool, "read_file");
  assert.equal(acpTools[0]?.mcpSemanticKind, "read");
  assert.equal(acpTools[0]?.viewPayload?.kind, "read");
  assert.equal(acpTools[1]?.toolKind, "mcp");
  assert.equal(acpTools[1]?.mcpServer, "probe_mcp");
  assert.equal(acpTools[1]?.mcpTool, "echo");
  assert.equal(acpTools[1]?.brief, "Echo hi");
  assert.equal(state.diffRevisionByCwd?.[diffKey] ?? 0, 0);

  // 2. File-modifying call_mcp_tool (edit_file) DOES bump diffRevision
  applyMetisSessionEventsToDesktopState(state, "local", {
    sessionId,
    protocol: "acp",
    lastSeq: 3,
    hasMore: false,
    events: [
      {
        seq: 3,
        sessionId,
        protocol: "acp",
        timestampMs: 1_200,
        kind: "tool_call",
        callId: "mcp-edit-1",
        name: "call_mcp_tool",
        summary: "call_mcp_tool",
        rawInput: {
          ServerName: "fs",
          ToolName: "edit_file",
          Arguments: {
            path: "src/app.ts",
            old_string: "a",
            new_string: "b",
          },
        },
        status: "done",
      },
    ],
  });
  const editTool = state.messagesBySession[sessionId]?.[0]?.toolCalls?.[2];
  assert.equal(editTool?.mcpSemanticKind, "edit");
  assert.equal(editTool?.viewPayload?.kind, "edit");
  assert.equal(state.diffRevisionByCwd?.[diffKey], 1);

  // 3. DSH electron-stream tool/call + tool/result uses mcpSemanticKind for diffRevision gating
  const dshState = makeTestState("dsh-mcp-1", "deepseek");
  dshState.mcpServersByNode = {
    local: [{ name: "probe_mcp", transport: "stdio", status: "connected" }],
  };
  applySessionEvent(
    dshState,
    "dsh-mcp-1",
    {
      type: "tool/call",
      data: {
        callId: "dsh-mcp-ro",
        name: "call_mcp_tool",
        arguments: {
          ServerName: "fs",
          ToolName: "read_file",
          Arguments: { path: "README.md" },
        },
      },
    },
    1,
  );
  applySessionEvent(
    dshState,
    "dsh-mcp-1",
    {
      type: "tool/result",
      data: {
        toolCallId: "dsh-mcp-ro",
        content: "# Metis",
      },
    },
    2,
  );
  assert.equal(dshState.diffRevisionByCwd?.[diffKey] ?? 0, 0);

  applySessionEvent(
    dshState,
    "dsh-mcp-1",
    {
      type: "tool/call",
      data: {
        callId: "dsh-mcp-edit",
        name: "call_mcp_tool",
        arguments: {
          ServerName: "fs",
          ToolName: "write_file",
          Arguments: { path: "src/new.ts", content: "export const ok = true;\n" },
        },
      },
    },
    3,
  );
  applySessionEvent(
    dshState,
    "dsh-mcp-1",
    {
      type: "tool/result",
      data: {
        toolCallId: "dsh-mcp-edit",
        content: "Wrote file",
      },
    },
    4,
  );
  const dshEdit = dshState.messagesBySession["dsh-mcp-1"]?.[0]?.toolCalls?.find(
    (t) => t.id === "dsh-mcp-edit",
  );
  assert.equal(dshEdit?.mcpServer, "fs");
  assert.equal(dshEdit?.mcpTool, "write_file");
  assert.equal(dshEdit?.mcpSemanticKind, "edit");
  assert.equal(dshEdit?.viewPayload?.kind, "edit");
  assert.equal(dshState.diffRevisionByCwd?.[diffKey], 1);
});

test("MCP semantic skill richness gate aligns Desktop with server across id, rawOutput, frontmatter, path, and bare fallback", () => {
  // 1. structuredInput.id promotes to semantic skill viewPayload
  const byId = enrichToolCallFields({
    name: "call_mcp_tool",
    rawInput: {
      ServerName: "skills",
      ToolName: "load_skill",
      Arguments: { id: "ui-design" },
    },
    status: "done",
  });
  assert.equal(byId.mcpSemanticKind, "skill");
  assert.deepEqual(byId.viewPayload, {
    kind: "skill",
    name: "ui-design",
  });

  // 2. rawOutput.{name,skillName,skill} promotes to semantic skill viewPayload
  const byRawOutput = enrichToolCallFields({
    name: "mcp__skills__load_skill",
    rawInput: {},
    rawOutput: { skillName: "doc-maintenance" },
    status: "done",
  });
  assert.equal(byRawOutput.mcpSemanticKind, "skill");
  assert.deepEqual(byRawOutput.viewPayload, {
    kind: "skill",
    name: "doc-maintenance",
  });

  // 3. YAML frontmatter name (without description) promotes to semantic skill viewPayload
  const byFrontmatter = enrichToolCallFields({
    name: "mcp__skills__load_skill",
    rawInput: {},
    outputPreview: "---\nname: review\n---\n# Review checklist",
    status: "done",
  });
  assert.equal(byFrontmatter.mcpSemanticKind, "skill");
  assert.deepEqual(byFrontmatter.viewPayload, {
    kind: "skill",
    name: "review",
  });

  // 4. Path-derived name promotes to semantic skill viewPayload
  const byPath = enrichToolCallFields({
    name: "mcp__skills__load_skill",
    rawInput: {},
    locations: [{ path: "/repo/.agents/skills/disk-cleanup/SKILL.md" }],
    status: "done",
  });
  assert.equal(byPath.mcpSemanticKind, "skill");
  assert.deepEqual(byPath.viewPayload, {
    kind: "skill",
    name: "disk-cleanup",
    path: "/repo/.agents/skills/disk-cleanup/SKILL.md",
  });

  // 5. Bare load_skill without explicit skill identity falls back cleanly to { kind: "mcp" }
  const bareSkill = enrichToolCallFields({
    name: "mcp__skills__load_skill",
    summary: "load_skill",
    rawInput: {},
    status: "done",
  });
  assert.equal(bareSkill.mcpSemanticKind, "skill");
  assert.deepEqual(bareSkill.viewPayload, {
    kind: "mcp",
    server: "skills",
    tool: "load_skill",
  });
});

test("Phase 2B: metis-search and metis-terminal MCP semantic classification, SearchToolView gate, and terminal parity", () => {
  // 1. metis-search search_content while running (empty groups) passes SearchToolView gate
  const runningSearch = enrichToolCallFields({
    name: "mcp_metis_search_search_content",
    rawInput: {
      query: "InternalCapabilityBridge",
      path: "packages/agent-server",
    },
    status: "running",
  });
  assert.equal(runningSearch.toolKind, "mcp");
  assert.equal(runningSearch.mcpServer, "metis-search");
  assert.equal(runningSearch.mcpTool, "search_content");
  assert.equal(runningSearch.mcpSemanticKind, "search");
  assert.deepEqual(runningSearch.viewPayload, {
    kind: "search",
    query: "InternalCapabilityBridge",
    scope: "packages/agent-server",
    totalMatches: 0,
    totalFiles: 0,
    groups: [],
  });

  // 2. metis-search search_content completion update omitting rawInput preserves query & scope
  const doneSearch = enrichToolCallFields({
    name: "mcp_metis_search_search_content",
    outputPreview: JSON.stringify({
      matches: [
        {
          path: "packages/agent-server/src/internal-capability-bridge.ts",
          line: 42,
          text: "export class InternalCapabilityBridge {",
        },
      ],
      truncated: true,
    }),
    status: "done",
    existing: runningSearch,
  });
  assert.equal(doneSearch.viewPayload?.kind, "search");
  if (doneSearch.viewPayload?.kind === "search") {
    assert.equal(doneSearch.viewPayload.query, "InternalCapabilityBridge");
    assert.equal(doneSearch.viewPayload.scope, "packages/agent-server");
    assert.equal(doneSearch.viewPayload.totalFiles, 1);
    assert.equal(doneSearch.viewPayload.totalMatches, 1);
    assert.equal(doneSearch.viewPayload.truncated, true);
    assert.deepEqual(doneSearch.viewPayload.groups, [
      {
        path: "packages/agent-server/src/internal-capability-bridge.ts",
        matches: [
          {
            line: 42,
            text: "export class InternalCapabilityBridge {",
          },
        ],
      },
    ]);
  }

  // 3. metis-search search_files with 0 matches via lazy call_mcp_tool passes SearchToolView gate
  const zeroMatchFiles = enrichToolCallFields({
    name: "call_mcp_tool",
    rawInput: {
      ServerName: "metis-search",
      ToolName: "search_files",
      Arguments: { pattern: "*.nonexistent", path: "apps/desktop" },
    },
    outputPreview: JSON.stringify({ files: [], truncated: false }),
    status: "done",
  });
  assert.equal(zeroMatchFiles.toolKind, "mcp");
  assert.equal(zeroMatchFiles.mcpServer, "metis-search");
  assert.equal(zeroMatchFiles.mcpTool, "search_files");
  assert.equal(zeroMatchFiles.mcpSemanticKind, "search");
  assert.deepEqual(zeroMatchFiles.viewPayload, {
    kind: "search",
    query: "*.nonexistent",
    scope: "apps/desktop",
    totalMatches: 0,
    totalFiles: 0,
    groups: [],
  });

  // 4. metis-search search_files with scope-only input passes SearchToolView gate
  const scopeOnlySearch = enrichToolCallFields({
    name: "mcp__metis-search__search_files",
    rawInput: { path: "packages/protocol" },
    status: "running",
  });
  assert.equal(scopeOnlySearch.mcpServer, "metis-search");
  assert.equal(scopeOnlySearch.mcpSemanticKind, "search");
  assert.equal(scopeOnlySearch.viewPayload?.kind, "search");

  // 5. metis-terminal run_command stays on rich execute TerminalToolCard payload (direct & lazy)
  const directRunCmd = enrichToolCallFields({
    name: "mcp_metis_terminal_run_command",
    rawInput: {
      command: "pnpm --filter @metis/desktop test",
      cwd: "/work/metis",
      wait_ms: 5000,
    },
    rawOutput: {
      task_id: "term-1",
      status: "completed",
      exit_code: 0,
      stdout: "PASS all tests\n",
      stderr: "",
    },
    status: "done",
  });
  assert.equal(directRunCmd.toolKind, "mcp");
  assert.equal(directRunCmd.mcpServer, "metis-terminal");
  assert.equal(directRunCmd.mcpTool, "run_command");
  assert.equal(directRunCmd.mcpSemanticKind, "execute");
  assert.equal(directRunCmd.command, "pnpm --filter @metis/desktop test");
  assert.equal(directRunCmd.viewPayload?.kind, "execute");
  if (directRunCmd.viewPayload?.kind === "execute") {
    assert.equal(
      directRunCmd.viewPayload.command,
      "pnpm --filter @metis/desktop test",
    );
    assert.equal(directRunCmd.viewPayload.cwd, "/work/metis");
    assert.equal(directRunCmd.viewPayload.exitCode, 0);
    assert.equal(directRunCmd.viewPayload.stdout, "PASS all tests\n");
  }

  const lazyRunCmd = enrichToolCallFields({
    name: "call_mcp_tool",
    rawInput: {
      ServerName: "metis-terminal",
      ToolName: "run_command",
      Arguments: { command: "git status -s" },
      toolSummary: "Inspect git working tree",
    },
    outputPreview: " M README.md",
    status: "done",
  });
  assert.equal(lazyRunCmd.toolKind, "mcp");
  assert.equal(lazyRunCmd.mcpServer, "metis-terminal");
  assert.equal(lazyRunCmd.mcpTool, "run_command");
  assert.equal(lazyRunCmd.mcpSemanticKind, "execute");
  assert.equal(lazyRunCmd.command, "git status -s");
  assert.equal(lazyRunCmd.viewPayload?.kind, "execute");
  if (lazyRunCmd.viewPayload?.kind === "execute") {
    assert.equal(lazyRunCmd.viewPayload.command, "git status -s");
    assert.equal(lazyRunCmd.viewPayload.brief, "Inspect git working tree");
    assert.equal(lazyRunCmd.viewPayload.combined, " M README.md");
  }

  // 6. metis-terminal task_list MUST classify as mcpSemanticKind='execute' (NEVER 'todo')
  const termTaskList = enrichToolCallFields({
    name: "mcp_metis_terminal_task_list",
    toolKind: "todo",
    rawInput: { include_completed: true },
    outputPreview: JSON.stringify({
      tasks: [{ task_id: "term-1", command: "pnpm dev", status: "running" }],
    }),
    status: "done",
  });
  assert.equal(termTaskList.toolKind, "mcp");
  assert.equal(termTaskList.mcpServer, "metis-terminal");
  assert.equal(termTaskList.mcpTool, "task_list");
  assert.equal(termTaskList.mcpSemanticKind, "execute");
  assert.equal(termTaskList.viewPayload?.kind, "mcp");
  if (termTaskList.viewPayload?.kind === "mcp") {
    assert.equal(termTaskList.viewPayload.server, "metis-terminal");
    assert.equal(termTaskList.viewPayload.tool, "task_list");
    assert.deepEqual(termTaskList.viewPayload.args, { include_completed: true });
  }

  // 7. metis-terminal task_output & task_control classify cleanly as execute MCP calls without fake commands
  const termTaskOutput = enrichToolCallFields({
    name: "mcp__metis-terminal__task_output",
    rawInput: { task_id: "term-1", offset: 0, limit_bytes: 4096, tail: true },
    outputPreview: "server listening on :3000\n",
    status: "done",
  });
  assert.equal(termTaskOutput.toolKind, "mcp");
  assert.equal(termTaskOutput.mcpServer, "metis-terminal");
  assert.equal(termTaskOutput.mcpTool, "task_output");
  assert.equal(termTaskOutput.mcpSemanticKind, "execute");
  assert.equal(termTaskOutput.command, undefined);
  assert.equal(termTaskOutput.viewPayload?.kind, "mcp");

  const termTaskControl = enrichToolCallFields({
    name: "call_mcp_tool",
    rawInput: {
      ServerName: "metis-terminal",
      ToolName: "task_control",
      Arguments: { task_id: "term-1", action: "kill" },
    },
    outputPreview: '{"task_id":"term-1","killed":true}',
    status: "done",
  });
  assert.equal(termTaskControl.toolKind, "mcp");
  assert.equal(termTaskControl.mcpServer, "metis-terminal");
  assert.equal(termTaskControl.mcpTool, "task_control");
  assert.equal(termTaskControl.mcpSemanticKind, "execute");
  assert.equal(termTaskControl.command, undefined);
  assert.equal(termTaskControl.viewPayload?.kind, "mcp");

  // 8. runtime-events diffRevision gating: metis-search + read-only metis-terminal skip refresh, run_command refreshes
  const sessionId = "acp-phase2b-1";
  const state = makeTestState(sessionId, "acp:agy");
  const diffKey = diffRevisionKey("local", "/work/metis");

  applyMetisSessionEventsToDesktopState(state, "local", {
    sessionId,
    protocol: "acp",
    lastSeq: 3,
    hasMore: false,
    events: [
      {
        seq: 1,
        sessionId,
        protocol: "acp",
        timestampMs: 1_000,
        kind: "tool_call",
        callId: "p2b-search-1",
        name: "mcp_metis_search_search_files",
        rawInput: { pattern: "*.ts", path: "src" },
        outputPreview: '{"files":[]}',
        status: "done",
      },
      {
        seq: 2,
        sessionId,
        protocol: "acp",
        timestampMs: 1_100,
        kind: "tool_call",
        callId: "p2b-task-list-1",
        name: "mcp_metis_terminal_task_list",
        rawInput: { include_completed: true },
        outputPreview: '{"tasks":[]}',
        status: "done",
      },
      {
        seq: 3,
        sessionId,
        protocol: "acp",
        timestampMs: 1_200,
        kind: "tool_call",
        callId: "p2b-task-out-1",
        name: "mcp_metis_terminal_task_output",
        rawInput: { task_id: "t-1" },
        outputPreview: "ok",
        status: "done",
      },
    ],
  });
  assert.equal(state.diffRevisionByCwd?.[diffKey] ?? 0, 0);

  applyMetisSessionEventsToDesktopState(state, "local", {
    sessionId,
    protocol: "acp",
    lastSeq: 4,
    hasMore: false,
    events: [
      {
        seq: 4,
        sessionId,
        protocol: "acp",
        timestampMs: 1_300,
        kind: "tool_call",
        callId: "p2b-run-1",
        name: "mcp_metis_terminal_run_command",
        rawInput: { command: "touch hello.txt" },
        outputPreview: "",
        status: "done",
      },
    ],
  });
  assert.equal(state.diffRevisionByCwd?.[diffKey], 1);
  const runTool = state.messagesBySession[sessionId]?.[0]?.toolCalls?.[3];
  assert.equal(runTool?.mcpServer, "metis-terminal");
  assert.equal(runTool?.mcpTool, "run_command");
  assert.equal(runTool?.mcpSemanticKind, "execute");
  assert.equal(runTool?.viewPayload?.kind, "execute");
});

test("Phase 2B M8 parity: metis-search groups/files JSON envelopes and metis-terminal run_command JSON unwrapping", () => {
  // 1. metis-search/search_content returning structured `groups` (plus query/scope/truncated from JSON output alone)
  const groupedSearch = enrichToolCallFields({
    name: "mcp_metis_search_search_content",
    outputPreview: JSON.stringify({
      query: "ProjectEnvResolver",
      scope: "packages/agent-server",
      groups: [
        {
          path: "packages/agent-server/src/project-env-resolver.ts",
          matches: [
            { line: 120, text: "export class ProjectEnvResolver {" },
            { line: 894, text: "async resolveProjectEnv(" },
          ],
        },
      ],
      truncated: true,
    }),
    status: "done",
  });
  assert.equal(groupedSearch.toolKind, "mcp");
  assert.equal(groupedSearch.mcpServer, "metis-search");
  assert.equal(groupedSearch.mcpTool, "search_content");
  assert.equal(groupedSearch.mcpSemanticKind, "search");
  assert.deepEqual(groupedSearch.viewPayload, {
    kind: "search",
    query: "ProjectEnvResolver",
    scope: "packages/agent-server",
    totalMatches: 2,
    totalFiles: 1,
    truncated: true,
    groups: [
      {
        path: "packages/agent-server/src/project-env-resolver.ts",
        matches: [
          { line: 120, text: "export class ProjectEnvResolver {" },
          { line: 894, text: "async resolveProjectEnv(" },
        ],
      },
    ],
  });

  // 2. metis-search/search_content returning empty `groups: []` MUST stay empty structured groups
  //    (never fall through to raw JSON text lines!)
  const emptyGroupsSearch = enrichToolCallFields({
    name: "mcp__metis-search__search_content",
    outputPreview: JSON.stringify({
      query: "never_matched_symbol",
      scope: "apps/desktop",
      groups: [],
      truncated: false,
    }),
    status: "done",
  });
  assert.deepEqual(emptyGroupsSearch.viewPayload, {
    kind: "search",
    query: "never_matched_symbol",
    scope: "apps/desktop",
    totalMatches: 0,
    totalFiles: 0,
    groups: [],
  });

  // 3. metis-search/search_files returning structured `files` with query/scope from output JSON
  const filesSearch = enrichToolCallFields({
    name: "mcp_metis_search_search_files",
    outputPreview: JSON.stringify({
      pattern: "*.test.ts",
      path: "packages/agent-base",
      files: ["packages/agent-base/test/index.test.ts"],
      truncated: false,
    }),
    status: "done",
  });
  assert.deepEqual(filesSearch.viewPayload, {
    kind: "search",
    query: "*.test.ts",
    scope: "packages/agent-base",
    totalMatches: 0,
    totalFiles: 1,
    groups: [
      {
        path: "packages/agent-base/test/index.test.ts",
        matches: [],
      },
    ],
  });

  // 4. metis-terminal/run_command JSON result envelope unwraps cleanly into TerminalToolCard payload
  //    even when rawInput is absent on the completion event (and never renders raw JSON as combined output)
  const unwrappedRunCmd = enrichToolCallFields({
    name: "mcp_metis_terminal_run_command",
    outputPreview: JSON.stringify({
      taskId: "term-42",
      status: "completed",
      command: "pnpm --filter @metis/agent-base test",
      cwd: "/work/metis",
      exitCode: 0,
      output: "ok 1 - all tests passed\n",
      truncated: true,
    }),
    status: "done",
  });
  assert.equal(unwrappedRunCmd.toolKind, "mcp");
  assert.equal(unwrappedRunCmd.mcpServer, "metis-terminal");
  assert.equal(unwrappedRunCmd.mcpTool, "run_command");
  assert.equal(unwrappedRunCmd.mcpSemanticKind, "execute");
  assert.deepEqual(unwrappedRunCmd.viewPayload, {
    kind: "execute",
    command: "pnpm --filter @metis/agent-base test",
    cwd: "/work/metis",
    exitCode: 0,
    combined: "ok 1 - all tests passed\n",
    truncated: true,
  });

  // 5. metis-terminal/run_command JSON envelope with `outputTail` and empty `output` does not leak raw JSON
  const outputTailRunCmd = enrichToolCallFields({
    name: "mcp__metis-terminal__run_command",
    rawInput: { command: "pnpm dev" },
    outputPreview: JSON.stringify({
      taskId: "term-43",
      command: "pnpm dev",
      cwd: "/work/metis",
      exitCode: null,
      outputTail: "listening on 127.0.0.1:4780\n",
      truncated: false,
    }),
    status: "running",
  });
  assert.deepEqual(outputTailRunCmd.viewPayload, {
    kind: "execute",
    command: "pnpm dev",
    cwd: "/work/metis",
    combined: "listening on 127.0.0.1:4780\n",
  });

  const emptyOutputRunCmd = enrichToolCallFields({
    name: "mcp__metis-terminal__run_command",
    rawInput: { command: "true" },
    outputPreview: JSON.stringify({
      taskId: "term-44",
      command: "true",
      cwd: "/work/metis",
      exitCode: 0,
      output: "",
      truncated: false,
    }),
    status: "done",
  });
  assert.deepEqual(emptyOutputRunCmd.viewPayload, {
    kind: "execute",
    command: "true",
    cwd: "/work/metis",
    exitCode: 0,
  });

  // 6. metis-terminal task_output/task_control/task_list JSON envelopes containing `command`
  //    MUST NOT fabricate a TerminalToolCard execute payload!
  const taskOutputEnvelope = enrichToolCallFields({
    name: "mcp_metis_terminal_task_output",
    rawInput: { task_id: "term-42" },
    outputPreview: JSON.stringify({
      taskId: "term-42",
      command: "pnpm test",
      cwd: "/work/metis",
      exitCode: 0,
      output: "PASS\n",
      truncated: false,
    }),
    status: "done",
  });
  assert.equal(taskOutputEnvelope.mcpSemanticKind, "execute");
  assert.equal(taskOutputEnvelope.command, undefined);
  assert.equal(taskOutputEnvelope.viewPayload?.kind, "mcp");

  const taskControlEnvelope = enrichToolCallFields({
    name: "mcp_metis_terminal_task_control",
    rawInput: { task_id: "term-42", action: "kill" },
    outputPreview: JSON.stringify({
      taskId: "term-42",
      command: "pnpm dev",
      killed: true,
    }),
    status: "done",
  });
  assert.equal(taskControlEnvelope.mcpSemanticKind, "execute");
  assert.equal(taskControlEnvelope.command, undefined);
  assert.equal(taskControlEnvelope.viewPayload?.kind, "mcp");
});

test("metis-agents tools build and merge canonical subagent viewPayloads across eager, hashed, lazy, and truncated preview forms", () => {
  // 1. Running agent_spawn with 500-char truncated inputPreview + AGY hashed server alias
  const runningSpawn = enrichToolCallFields({
    name: "mcp_metis-agents_f40692af_agent_spawn",
    isSubagent: true,
    status: "running",
    inputPreview:
      '{"mode":"continuable","role":"explorer","title":"Trace UI","wait_ms":45000,"prompt":"Goal:\\nAudit subagent rendering…',
    hashedBuiltinMcpServers: ["metis-agents"],
  });
  assert.equal(runningSpawn.mcpServer, "metis-agents");
  assert.equal(runningSpawn.mcpTool, "agent_spawn");
  assert.equal(runningSpawn.toolKind, "subagent");
  assert.ok(runningSpawn.viewPayload?.kind === "subagent");
  assert.equal(runningSpawn.viewPayload.operation, "spawn");
  assert.equal(runningSpawn.viewPayload.role, "explorer");
  assert.equal(runningSpawn.viewPayload.title, "Trace UI");
  assert.equal(runningSpawn.viewPayload.mode, "continuable");
  assert.equal(runningSpawn.viewPayload.waitMs, 45000);
  assert.ok(runningSpawn.viewPayload.prompt?.includes("Audit subagent rendering"));

  // 2. Completing agent_spawn preserves earlier prompt/title/waitMs when output arrives
  const completedSpawn = enrichToolCallFields({
    name: "mcp_metis-agents_f40692af_agent_spawn",
    isSubagent: true,
    status: "done",
    outputPreview: JSON.stringify({
      child_session_id: "acp-agy-child-1",
      role: "explorer",
      engine: "acp:agy",
      status: "running",
      mode: "continuable",
      elapsed_ms: 45001,
    }),
    hashedBuiltinMcpServers: ["metis-agents"],
    existing: runningSpawn,
  });
  assert.ok(completedSpawn.viewPayload?.kind === "subagent");
  assert.equal(completedSpawn.viewPayload.childSessionId, "acp-agy-child-1");
  assert.equal(completedSpawn.viewPayload.title, "Trace UI");
  assert.ok(completedSpawn.viewPayload.prompt?.includes("Audit subagent rendering"));
  assert.equal(completedSpawn.viewPayload.elapsedMs, 45001);
  assert.equal(completedSpawn.viewPayload.reply, undefined);

  // 3. agent_status list mode stays toolKind='mcp' while producing rich subagent roster viewPayload
  const statusList = enrichToolCallFields({
    name: "mcp_metis-agents_agent_status",
    status: "done",
    rawInput: { include_completed: true },
    outputPreview: JSON.stringify({
      children: [
        {
          child_session_id: "acp-agy-child-1",
          role: "explorer",
          engine: "acp:agy",
          state: "idle",
          status: "completed",
          mode: "continuable",
          title: "Trace UI",
        },
      ],
      total: 1,
      truncated: false,
    }),
  });
  assert.equal(statusList.toolKind, "mcp");
  assert.equal(statusList.mcpSemanticKind, "subagent");
  assert.ok(statusList.viewPayload?.kind === "subagent");
  assert.equal(statusList.viewPayload.operation, "status");
  assert.equal(statusList.viewPayload.children?.length, 1);

  // 4. agent_cancel builds structured cancel viewPayload
  const cancelCall = enrichToolCallFields({
    name: "call_mcp_tool",
    status: "done",
    rawInput: {
      ServerName: "metis-agents",
      ToolName: "agent_cancel",
      Arguments: { child_session_id: "acp-agy-child-1" },
    },
    outputPreview: JSON.stringify({
      child_session_id: "acp-agy-child-1",
      status: "cancelled",
    }),
  });
  assert.equal(cancelCall.toolKind, "mcp");
  assert.ok(cancelCall.viewPayload?.kind === "subagent");
  assert.equal(cancelCall.viewPayload.operation, "cancel");
  assert.equal(cancelCall.viewPayload.childStatus, "cancelled");

  // 5. Regression (Major #5c): stateless lazy call_mcp_tool fallback does NOT clobber existing subagent payload
  const lazyStart = enrichToolCallFields({
    name: "call_mcp_tool",
    status: "running",
    rawInput: {
      ServerName: "metis-agents",
      ToolName: "agent_spawn",
      Arguments: {
        role: "explorer",
        title: "Lazy Scout",
        prompt: "Inspect lazy merge behavior end-to-end.",
        wait_ms: 30000,
      },
    },
  });
  assert.ok(lazyStart.viewPayload?.kind === "subagent");
  const lazyResult = enrichToolCallFields({
    name: "call_mcp_tool",
    status: "done",
    viewPayload: {
      kind: "mcp",
      tool: "call_mcp_tool",
      resultText: JSON.stringify({
        child_session_id: "acp-agy-lazy-1",
        role: "explorer",
        status: "completed",
        reply: "Lazy merge preserved.",
      }),
    },
    existing: lazyStart,
  });
  assert.ok(lazyResult.viewPayload?.kind === "subagent");
  assert.equal(lazyResult.viewPayload.operation, "spawn");
  assert.equal(lazyResult.viewPayload.prompt, "Inspect lazy merge behavior end-to-end.");
  assert.equal(lazyResult.viewPayload.waitMs, 30000);
  assert.equal(lazyResult.viewPayload.reply, "Lazy merge preserved.");
  assert.equal(lazyResult.viewPayload.childSessionId, "acp-agy-lazy-1");

  // 6. Regression (Minor #9c): truncated lazy call_mcp_tool inputPreview preserves numeric/boolean args
  const truncatedLazy = enrichToolCallFields({
    name: "call_mcp_tool",
    status: "running",
    inputPreview:
      '{"ServerName":"metis-agents","ToolName":"agent_status","Arguments":{"include_completed":true,"wait_ms":60000,"child_session_id":"acp-agy-c1…',
  });
  assert.ok(truncatedLazy.viewPayload?.kind === "subagent");
  assert.equal(truncatedLazy.viewPayload.operation, "status");
  assert.equal(truncatedLazy.viewPayload.includeCompleted, true);
  assert.equal(truncatedLazy.viewPayload.waitMs, 60000);
});

test("Review regressions: MCP incremental merge preserves >500-char args, streaming work_mutate skips edit/diff, unhydrated subagent steps stay Chinese, and foreign MCP stays isolated", () => {
  // 1. Major #2: mergeViewPayloadWithExisting preserves full >500-char args on incremental completion
  const longSpec = `# 详细立项规格\n${"验证字段完整性与无截断持久化。".repeat(36)}`;
  assert.ok(longSpec.length > 500, "test fixture must exceed 500-char inputPreview limit");
  const initialUpdateSpec = enrichToolCallFields({
    name: "mcp_metis-work_work_signal",
    status: "running",
    mcpServer: "metis-work",
    mcpTool: "work_signal",
    rawInput: {
      op: "update_spec",
      workId: "wrk_merge_1",
      livingSpec: longSpec,
      acceptance: ["标准一", "标准二"],
      expectedOutputs: [{ title: "方案文档", path: ".metis/plans/spec.md" }],
    },
  });
  assert.ok(initialUpdateSpec.viewPayload?.kind === "mcp");
  assert.equal(initialUpdateSpec.viewPayload.args?.op, "update_spec");
  assert.deepEqual(initialUpdateSpec.viewPayload.args?.acceptance, ["标准一", "标准二"]);

  // 1a. Explicit server payload on completion omits rawInput/args (sinceSeq > 0 ACP polling)
  const completedServerMerge = enrichToolCallFields({
    name: "mcp_metis-work_work_signal",
    status: "done",
    mcpServer: "metis-work",
    mcpTool: "work_signal",
    viewPayload: {
      kind: "mcp",
      server: "metis-work",
      tool: "work_signal",
      resultText: JSON.stringify({ event: { type: "signal.update_spec", payload: { updatedFields: ["livingSpec", "acceptance"] } } }),
    },
    existing: initialUpdateSpec,
  });
  assert.ok(completedServerMerge.viewPayload?.kind === "mcp");
  assert.equal(completedServerMerge.viewPayload.server, "metis-work");
  assert.equal(completedServerMerge.viewPayload.tool, "work_signal");
  assert.equal(completedServerMerge.viewPayload.args?.op, "update_spec");
  assert.equal(completedServerMerge.viewPayload.args?.livingSpec, longSpec);
  assert.deepEqual(completedServerMerge.viewPayload.args?.acceptance, ["标准一", "标准二"]);
  assert.match(completedServerMerge.viewPayload.resultText ?? "", /signal\.update_spec/);

  // 1b. Client-derived fallback with lazy wrapper name preserves non-lazy tool name & args
  const completedClientMerge = enrichToolCallFields({
    name: "call_mcp_tool",
    status: "done",
    outputPreview: JSON.stringify({ ok: true }),
    existing: initialUpdateSpec,
  });
  assert.ok(completedClientMerge.viewPayload?.kind === "mcp");
  assert.equal(completedClientMerge.viewPayload.server, "metis-work");
  assert.equal(completedClientMerge.viewPayload.tool, "work_signal");
  assert.equal(completedClientMerge.viewPayload.args?.livingSpec, longSpec);
  assert.equal(completedClientMerge.viewPayload.resultText, JSON.stringify({ ok: true }));

  // 2. Minor #4: buildStreamingToolViewPayload never projects metis-work streaming deltas to edit/diff
  const streamingWorkMutate = buildStreamingToolViewPayload(
    "work_mutate",
    '{"op":"update","workId":"wrk_1","path":"src/app.ts","content":"hello world","summary":"更新事项"}',
    "mcp",
    {
      mcpServer: "metis-work",
      mcpTool: "work_mutate",
      mcpSemanticKind: "edit",
    },
  );
  assert.ok(streamingWorkMutate && streamingWorkMutate.kind === "mcp");
  assert.equal(streamingWorkMutate.server, "metis-work");
  assert.equal(streamingWorkMutate.tool, "work_mutate");

  const streamingBareWorkMutate = buildStreamingToolViewPayload(
    "work_mutate",
    '{"op":"update","path":"src/app.ts","content":"hello world"}',
    "other",
  );
  assert.ok(streamingBareWorkMutate && streamingBareWorkMutate.kind === "mcp");
  assert.equal(streamingBareWorkMutate.server, "metis-work");
  assert.equal(streamingBareWorkMutate.tool, "work_mutate");

  // Foreign MCP server edit tool is NOT hijacked into metis-work
  const streamingForeignEdit = buildStreamingToolViewPayload(
    "work_mutate",
    '{"path":"src/app.ts","content":"hello world"}',
    "mcp",
    {
      mcpServer: "custom-mcp",
      mcpTool: "work_mutate",
      mcpSemanticKind: "edit",
    },
  );
  assert.ok(streamingForeignEdit && streamingForeignEdit.kind === "edit");

  // 3. Minor #5a: runtime-events unhydrated subagent step preview uses Chinese verb+subtitle, not English brief
  const subState = makeTestState("acp-agy-parent-work-1", "acp:agy");
  const childSessionId = "acp-agy-child-work-1";
  const subBatch: HostSessionEventsResponse = {
    sessionId: "acp-agy-parent-work-1",
    protocol: "acp",
    latestSeq: 2,
    events: [
      {
        seq: 1,
        sessionId: "acp-agy-parent-work-1",
        protocol: "acp",
        timestampMs: 1_000,
        kind: "tool_call",
        callId: "tc-parent-spawn",
        name: "mcp_metis-agents_agent_spawn",
        summary: "Dispatch worker",
        status: "running",
        isSubagent: true,
        delegatedChildSessionId: childSessionId,
      },
      {
        seq: 2,
        sessionId: "acp-agy-parent-work-1",
        protocol: "acp",
        timestampMs: 1_200,
        kind: "tool_call",
        callId: "tc-child-work-step",
        name: "mcp_metis-work_work_query",
        mcpServer: "metis-work",
        mcpTool: "work_query",
        summary: "Inspect active work item",
        brief: "Inspect active work item",
        status: "running",
        isSubagent: false,
        originChildSessionId: childSessionId,
        rawInput: { op: "show", workId: "wrk_child_42" },
      },
    ],
  };
  applyMetisSessionEventsToDesktopState(subState, "local", subBatch);
  const parentTool =
    subState.messagesBySession["acp-agy-parent-work-1"]?.[0]?.toolCalls?.[0];
  assert.ok(parentTool?.subagentProgress);
  assert.equal(parentTool.subagentProgress.activeAction, "查看事项详情 · wrk_child_42");
  assert.equal(
    parentTool.subagentProgress.recentSteps[0]?.summary,
    "查看事项详情 · wrk_child_42",
  );
  assert.equal(
    parentTool.subagentProgress.activeAction?.includes("Inspect active work item"),
    false,
  );

  // 4. Minor #5c: extractContentText respects explicit foreign mcpServer on colliding bare tool name
  const extracted = extractContentText([
    {
      type: "tool-call",
      id: "tc-bare-builtin",
      name: "work_query",
      input: { op: "show", workId: "wrk_builtin_1" },
    },
    {
      type: "tool-call",
      id: "tc-foreign-collision",
      name: "work_query",
      mcpServer: "foreign-mcp",
      mcpTool: "work_query",
      input: { op: "show", workId: "wrk_foreign_1", title: "Foreign Ticket" },
    },
  ]);
  assert.equal(extracted.tools[0]?.mcpServer, "metis-work");
  assert.equal(extracted.tools[0]?.summary, "查看事项详情 · wrk_builtin_1");
  assert.equal(extracted.tools[1]?.mcpServer, "foreign-mcp");
  assert.equal(extracted.tools[1]?.summary, "Foreign Ticket");
});

test("S4 path-utils recognizes metis:// virtual URIs in href and inline code while rejecting foreign schemes", async () => {
  const { parseFileReferenceHref, parseInlineCodeFileRef } = await import(
    "../renderer/bridge/path-utils.ts"
  );
  const workUri = "metis://work/wrk_0my60xhxb21c5f0457dd9/artifact/art_0my7il2u03faa136f99ed";
  const sessionUri = "metis://session/artifacts/plans/s4-design.md";

  assert.deepEqual(parseFileReferenceHref(workUri), { rawPath: workUri });
  assert.deepEqual(parseFileReferenceHref(sessionUri), { rawPath: sessionUri });
  assert.deepEqual(parseInlineCodeFileRef(workUri), { rawPath: workUri });
  assert.deepEqual(parseInlineCodeFileRef(sessionUri), { rawPath: sessionUri });
  assert.equal(parseFileReferenceHref("metis://invalid/path"), null);
  assert.equal(parseInlineCodeFileRef("https://example.com/foo.md"), null);
});
