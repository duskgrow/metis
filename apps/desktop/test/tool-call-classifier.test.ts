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
