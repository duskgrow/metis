import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import type { HostSessionEventsResponse } from "@metis/protocol/runtime";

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

const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { applyMetisSessionEventsToDesktopState } = await import(
  "../renderer/bridge/runtime-events.ts"
);

function makeHost(id = "local", name = "本机") {
  return {
    id,
    name,
    isLocal: true,
    status: "online" as const,
    lifecycle: "active" as const,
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
    permissionPreset: "default" as const,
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

test("applyMetisSessionEventsToDesktopState consumes full DSH lifecycle across streaming, tools, receipts, usage, notice, and turn_complete", () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()] as never;
  state.sessions = [makeSession("s-dsh-1")];
  // Pre-seed optimistic user message & optimistic command receipt to verify deduplication
  state.messagesBySession["s-dsh-1"] = [
    {
      id: "u-opt-100",
      seq: 1,
      role: "user",
      content: "帮我检查 build 脚本",
      timestamp: "10:00",
      createdAt: 1_700_000_000_000,
      mode: "send",
    },
    {
      id: "cmd-opt-101",
      seq: 2,
      role: "assistant",
      content: "已切入计划模式（plan）",
      timestamp: "10:00",
      createdAt: 1_700_000_000_500,
      receipt: {
        kind: "command",
        decision: "success",
        status: "success",
        title: "/plan",
        commandName: "plan",
        detail: "已切入计划模式（plan）",
        hostLabel: "本机",
        cwd: "/repo/metis",
      },
    },
  ];

  const batch1: HostSessionEventsResponse = {
    sessionId: "s-dsh-1",
    protocol: "dsh",
    lastSeq: 10,
    hasMore: false,
    events: [
      {
        seq: 1,
        sessionId: "s-dsh-1",
        protocol: "dsh",
        timestampMs: 1_700_000_001_000,
        kind: "user_message",
        id: "dsh-u-1",
        text: "帮我检查 build 脚本",
        mode: "send",
      },
      {
        seq: 2,
        sessionId: "s-dsh-1",
        protocol: "dsh",
        timestampMs: 1_700_000_001_100,
        kind: "command_receipt",
        commandId: "c-plan-1",
        name: "permission",
        args: "plan",
        status: "success",
        text: "权限模式已切换为 plan",
      },
      {
        seq: 3,
        sessionId: "s-dsh-1",
        protocol: "dsh",
        timestampMs: 1_700_000_001_200,
        kind: "system_notice",
        label: "上下文提醒",
        detail: "已加载 AGENTS.md 规则",
        form: "info",
      },
      {
        seq: 4,
        sessionId: "s-dsh-1",
        protocol: "dsh",
        timestampMs: 1_700_000_001_300,
        kind: "thinking_delta",
        messageId: "msg-a-1",
        text: "先读取 ",
      },
      {
        seq: 5,
        sessionId: "s-dsh-1",
        protocol: "dsh",
        timestampMs: 1_700_000_001_400,
        kind: "thinking_delta",
        messageId: "msg-a-1",
        text: "package.json",
      },
      {
        seq: 6,
        sessionId: "s-dsh-1",
        protocol: "dsh",
        timestampMs: 1_700_000_001_500,
        kind: "tool_call",
        callId: "tc-1",
        name: "read_file",
        summary: "package.json",
        status: "running",
        inputPreview: '{"path":"package.json"}',
      },
      {
        seq: 7,
        sessionId: "s-dsh-1",
        protocol: "dsh",
        timestampMs: 1_700_000_001_800,
        kind: "tool_call",
        callId: "tc-1",
        name: "read_file",
        status: "done",
        outputPreview: '{"scripts":{"build":"tsc"}}',
        durationMs: 300,
        exitCode: 0,
      },
      {
        seq: 8,
        sessionId: "s-dsh-1",
        protocol: "dsh",
        timestampMs: 1_700_000_001_900,
        kind: "assistant_delta",
        messageId: "msg-a-1",
        text: "构建脚本 ",
      },
      {
        seq: 9,
        sessionId: "s-dsh-1",
        protocol: "dsh",
        timestampMs: 1_700_000_002_000,
        kind: "assistant_delta",
        messageId: "msg-a-1",
        text: "配置正常。",
      },
      {
        seq: 10,
        sessionId: "s-dsh-1",
        protocol: "dsh",
        timestampMs: 1_700_000_002_200,
        kind: "usage",
        contextUsedTokens: 32_000,
        contextWindowTokens: 128_000,
        inputTokens: 30_000,
        outputTokens: 2_000,
      },
    ],
  };

  const res1 = applyMetisSessionEventsToDesktopState(state, "local", batch1);
  assert.equal(res1.changed, true);
  assert.equal(res1.appliedEvents, 10);
  assert.equal(res1.lastSeq, 10);

  const msgs = state.messagesBySession["s-dsh-1"] ?? [];
  // 1 user (deduped in-place) + 1 command receipt (deduped in-place) + 1 system notice + 1 streaming assistant
  assert.equal(msgs.length, 4);
  assert.equal(msgs[0]?.id, "dsh-u-1");
  assert.equal(msgs[0]?.renderKey, "u-opt-100");
  assert.equal(msgs[1]?.id, "cmd-c-plan-1");
  assert.equal(msgs[1]?.receipt?.title, "/plan");
  assert.equal(msgs[2]?.systemContext?.label, "上下文提醒");
  assert.equal(msgs[2]?.systemContext?.detail, "已加载 AGENTS.md 规则");

  const assistant = msgs[3]!;
  assert.equal(assistant.id, "msg-a-1");
  assert.equal(assistant.streaming, true);
  assert.equal(assistant.thinking, "先读取 package.json");
  assert.equal(assistant.content, "构建脚本 配置正常。");
  assert.equal(assistant.blocks?.length, 3);
  assert.deepEqual(assistant.blocks?.[0], {
    kind: "reasoning",
    text: "先读取 package.json",
  });
  assert.equal(assistant.blocks?.[1]?.kind, "tools");
  const tool =
    assistant.blocks?.[1]?.kind === "tools"
      ? assistant.blocks[1].tools[0]
      : undefined;
  assert.equal(tool?.id, "tc-1");
  assert.equal(tool?.status, "done");
  assert.equal(tool?.durationMs, 300);
  assert.equal(tool?.exitCode, 0);
  assert.equal(tool?.outputPreview, '{"scripts":{"build":"tsc"}}');
  assert.equal(assistant.toolCalls?.[0]?.status, "done");
  assert.deepEqual(assistant.blocks?.[2], {
    kind: "text",
    text: "构建脚本 配置正常。",
  });

  const sess = state.sessions[0]!;
  assert.equal(sess.status, "running");
  assert.equal(sess.telemetry.contextUsedTokens, 32_000);
  assert.equal(sess.telemetry.contextWindow, 128_000);
  assert.equal(sess.telemetry.contextPct, 25);
  assert.equal(sess.telemetry.uncachedInputTokens, 30_000);
  assert.equal(sess.telemetry.outputTokens, 2_000);

  // Finalize with assistant_message + state_change + available_commands + turn_complete
  const batch2: HostSessionEventsResponse = {
    sessionId: "s-dsh-1",
    protocol: "dsh",
    lastSeq: 14,
    hasMore: false,
    events: [
      {
        seq: 11,
        sessionId: "s-dsh-1",
        protocol: "dsh",
        timestampMs: 1_700_000_002_500,
        kind: "assistant_message",
        id: "msg-a-1",
        text: "构建脚本配置正常，已完成检查。",
        thinking: "先读取 package.json",
        reasoningTokens: 42,
        turnNumber: 1,
      },
      {
        seq: 12,
        sessionId: "s-dsh-1",
        protocol: "dsh",
        timestampMs: 1_700_000_002_600,
        kind: "available_commands",
        commands: [
          {
            name: "status",
            description: "查看状态",
            source: "metis",
            executionKind: "action",
          },
          {
            name: "review:pr",
            description: "审查 PR",
            source: "skill",
            executionKind: "prompt",
          },
        ],
      },
      {
        seq: 13,
        sessionId: "s-dsh-1",
        protocol: "dsh",
        timestampMs: 1_700_000_002_700,
        kind: "state_change",
        permissionMode: "plan",
        model: "deepseek-reasoner",
        effort: "high",
        title: "检查 build 脚本",
      },
      {
        seq: 14,
        sessionId: "s-dsh-1",
        protocol: "dsh",
        timestampMs: 1_700_000_002_800,
        kind: "turn_complete",
        stopReason: "end_turn",
      },
    ],
  };

  const res2 = applyMetisSessionEventsToDesktopState(state, "local", batch2);
  assert.equal(res2.changed, true);
  assert.equal(assistant.streaming, false);
  assert.equal(assistant.content, "构建脚本配置正常，已完成检查。");
  assert.equal(assistant.turnNumber, 1);
  assert.equal(
    assistant.blocks?.[0]?.kind === "reasoning"
      ? assistant.blocks[0].reasoningTokens
      : undefined,
    42,
  );
  assert.equal(sess.status, "idle");
  assert.equal(sess.permissionPreset, "plan");
  assert.equal(sess.model, "deepseek-reasoner");
  assert.equal(sess.effort, "high");
  assert.equal(sess.title, "检查 build 脚本");
  assert.equal(state.commandsBySessionKey?.["s-dsh-1"]?.length, 2);
});

test("applyMetisSessionEventsToDesktopState consumes ACP permission_request/resolved, subagent tool_call, top-level metadata, and error turn_complete", () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost("remote-1", "GPU 节点")] as never;
  state.sessions = [
    makeSession("acp-agy-1", {
      hostId: "remote-1",
      hostName: "GPU 节点",
      provider: "acp:agy",
      status: "running",
    }),
  ];

  // 1. Permission request + subagent tool call + top-level metadata
  const permBatch: HostSessionEventsResponse = {
    sessionId: "acp-agy-1",
    protocol: "acp",
    lastSeq: 3,
    hasMore: true,
    state: "approval",
    permissionMode: "auto-edit",
    model: "gemini-4-neon",
    effort: "medium",
    title: "ACP 调试任务",
    availableCommands: [
      {
        name: "plan",
        description: "计划模式",
        source: "metis",
        executionKind: "action",
      },
      {
        name: "compact",
        description: "压缩上下文",
        source: "metis",
        executionKind: "action",
      },
    ],
    events: [
      {
        seq: 1,
        sessionId: "acp-agy-1",
        protocol: "acp",
        timestampMs: 1_700_000_010_000,
        kind: "tool_call",
        callId: "acp-tc-sub",
        name: "invoke_subagent",
        summary: "Codebase Researcher",
        status: "running",
        isSubagent: true,
        childSessionId: "acp-agy-sub-99",
      },
      {
        seq: 2,
        sessionId: "acp-agy-1",
        protocol: "acp",
        timestampMs: 1_700_000_010_500,
        kind: "permission_request",
        requestId: "perm-1",
        toolName: "run_command",
        title: "运行 rm -rf dist",
        command: "rm -rf dist",
        risk: "high",
        options: [
          { optionId: "allow_once", label: "允许一次", kind: "allow_once" },
          { optionId: "deny", label: "拒绝", kind: "reject_once" },
        ],
      },
    ],
  };

  const r1 = applyMetisSessionEventsToDesktopState(state, "remote-1", permBatch);
  assert.equal(r1.changed, true);
  assert.equal(r1.hasMore, true);
  const sess = state.sessions[0]!;
  assert.equal(sess.status, "approval");
  assert.equal(sess.permissionPreset, "auto-edit");
  assert.equal(sess.model, "gemini-4-neon");
  assert.equal(sess.effort, "medium");
  assert.equal(sess.title, "ACP 调试任务");
  assert.equal(state.commandsBySessionKey?.["acp-agy-1"]?.length, 2);

  const pending = state.pendingApprovalsBySession["acp-agy-1"];
  assert.ok(pending);
  assert.equal(pending?.id, "perm-1");
  assert.equal(pending?.riskLevel, "destructive");
  assert.equal(pending?.command, "rm -rf dist");

  const subTool = state.messagesBySession["acp-agy-1"]?.[0]?.toolCalls?.[0];
  assert.equal(subTool?.subagentSessionId, "acp-agy-sub-99");

  // 2. Permission resolved + turn_complete with error settles running tool to error & records session error
  const finishBatch: HostSessionEventsResponse = {
    sessionId: "acp-agy-1",
    protocol: "acp",
    lastSeq: 5,
    hasMore: false,
    events: [
      {
        seq: 4,
        sessionId: "acp-agy-1",
        protocol: "acp",
        timestampMs: 1_700_000_012_000,
        kind: "permission_resolved",
        requestId: "perm-1",
        decision: "deny",
      },
      {
        seq: 5,
        sessionId: "acp-agy-1",
        protocol: "acp",
        timestampMs: 1_700_000_012_500,
        kind: "turn_complete",
        stopReason: "error",
        error: "Rate limit exceeded",
      },
    ],
  };

  const r2 = applyMetisSessionEventsToDesktopState(
    state,
    "remote-1",
    finishBatch,
  );
  assert.equal(r2.changed, true);
  assert.equal(state.pendingApprovalsBySession["acp-agy-1"], undefined);
  assert.equal(sess.status, "idle");
  assert.equal(state.messagesBySession["acp-agy-1"]?.[0]?.streaming, false);
  assert.equal(
    state.messagesBySession["acp-agy-1"]?.[0]?.toolCalls?.[0]?.status,
    "error",
  );
  assert.ok(state.sessionErrorsBySession?.["acp-agy-1"]);
  assert.ok(state.lastError);

  // 3. Re-applying duplicate system_notice or user_message is idempotent
  const dupBatch: HostSessionEventsResponse = {
    sessionId: "acp-agy-1",
    protocol: "acp",
    lastSeq: 6,
    hasMore: false,
    events: [
      {
        seq: 6,
        sessionId: "acp-agy-1",
        protocol: "acp",
        timestampMs: 1_700_000_013_000,
        kind: "system_notice",
        label: "重试",
        detail: "连接已恢复",
      },
    ],
  };
  assert.equal(
    applyMetisSessionEventsToDesktopState(state, "remote-1", dupBatch).changed,
    true,
  );
  assert.equal(
    applyMetisSessionEventsToDesktopState(state, "remote-1", dupBatch).changed,
    false,
  );
});

test("applyMetisSessionEventsToDesktopState is strictly idempotent when re-applying identical seq batches (deltas, ID-less messages, permissions)", () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()] as never;
  state.sessions = [makeSession("s-idem")];

  const batch: HostSessionEventsResponse = {
    sessionId: "s-idem",
    protocol: "dsh",
    lastSeq: 4,
    hasMore: false,
    events: [
      {
        seq: 1,
        sessionId: "s-idem",
        protocol: "dsh",
        timestampMs: 1_700_000_001_000,
        kind: "thinking_delta",
        messageId: "m-1",
        text: "Think ",
      },
      {
        seq: 2,
        sessionId: "s-idem",
        protocol: "dsh",
        timestampMs: 1_700_000_001_100,
        kind: "assistant_delta",
        messageId: "m-1",
        text: "Answer",
      },
      {
        seq: 3,
        sessionId: "s-idem",
        protocol: "dsh",
        timestampMs: 1_700_000_001_200,
        kind: "assistant_message",
        text: "Final ID-less message",
      },
      {
        seq: 4,
        sessionId: "s-idem",
        protocol: "dsh",
        timestampMs: 1_700_000_001_300,
        kind: "assistant_message",
        text: "Second standalone ID-less message",
      },
    ],
  };

  const first = applyMetisSessionEventsToDesktopState(state, "local", batch);
  assert.equal(first.changed, true);
  assert.equal(first.appliedEvents, 4);
  assert.equal(state.messagesBySession["s-idem"]?.length, 2);
  assert.equal(state.messagesBySession["s-idem"]?.[0]?.thinking, "Think ");
  assert.equal(state.messagesBySession["s-idem"]?.[0]?.content, "Final ID-less message");

  // Re-applying the exact same batch must be a complete no-op
  const replay = applyMetisSessionEventsToDesktopState(state, "local", batch);
  assert.equal(replay.changed, false);
  assert.equal(replay.appliedEvents, 0);
  assert.equal(state.messagesBySession["s-idem"]?.length, 2);
  assert.equal(state.messagesBySession["s-idem"]?.[0]?.thinking, "Think ");
  assert.equal(state.messagesBySession["s-idem"]?.[0]?.content, "Final ID-less message");

  // A truncated resync replay performs a clean rebuild from the authoritative replay payload
  const truncatedBatch: HostSessionEventsResponse = {
    sessionId: "s-idem",
    protocol: "dsh",
    lastSeq: 4,
    hasMore: false,
    truncated: true,
    events: [
      {
        seq: 1,
        sessionId: "s-idem",
        protocol: "dsh",
        timestampMs: 1_700_000_001_000,
        kind: "thinking_delta",
        messageId: "m-1",
        text: "Think ",
      },
      {
        seq: 2,
        sessionId: "s-idem",
        protocol: "dsh",
        timestampMs: 1_700_000_001_100,
        kind: "assistant_delta",
        messageId: "m-1",
        text: "Answer",
      },
      {
        seq: 3,
        sessionId: "s-idem",
        protocol: "dsh",
        timestampMs: 1_700_000_001_200,
        kind: "assistant_message",
        text: "Final ID-less message",
      },
      {
        seq: 4,
        sessionId: "s-idem",
        protocol: "dsh",
        timestampMs: 1_700_000_001_300,
        kind: "assistant_message",
        text: "Second standalone ID-less message",
      },
    ],
  };
  applyMetisSessionEventsToDesktopState(state, "local", truncatedBatch);
  assert.equal(state.messagesBySession["s-idem"]?.length, 2);
});
test("applyMetisSessionEventsToDesktopState handles plan_update (set + remove), question_request (form + url), question_resolved, and state_change.configOptions", () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()] as never;
  state.sessions = [makeSession("s-m2-1")];

  // 1. plan_update set + state_change.configOptions + form question_request
  const batch1: HostSessionEventsResponse = {
    sessionId: "s-m2-1",
    protocol: "acp",
    lastSeq: 3,
    hasMore: false,
    events: [
      {
        seq: 1,
        sessionId: "s-m2-1",
        protocol: "acp",
        timestampMs: 1_700_000_010_000,
        kind: "plan_update",
        planId: "plan-1",
        plan: {
          planId: "plan-1",
          entries: [
            { id: "e1", content: "Inspect codebase", status: "completed" },
            {
              id: "e2",
              content: "Implement Desktop UI",
              status: "in_progress",
              priority: "high",
            },
            { id: "e3", content: "Run tests", status: "pending" },
          ],
          updatedAtMs: 1_700_000_010_000,
        },
        entries: [
          { id: "e1", content: "Inspect codebase", status: "completed" },
          {
            id: "e2",
            content: "Implement Desktop UI",
            status: "in_progress",
            priority: "high",
          },
          { id: "e3", content: "Run tests", status: "pending" },
        ],
      },
      {
        seq: 2,
        sessionId: "s-m2-1",
        protocol: "acp",
        timestampMs: 1_700_000_011_000,
        kind: "state_change",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "claude-sonnet-4",
            options: [{ value: "claude-sonnet-4", name: "Claude Sonnet 4" }],
          },
          {
            id: "web_search",
            name: "Web Search",
            type: "boolean",
            currentValue: true,
            defaultValue: false,
          },
        ],
      },
      {
        seq: 3,
        sessionId: "s-m2-1",
        protocol: "acp",
        timestampMs: 1_700_000_012_000,
        kind: "question_request",
        requestId: "elicit-form-1",
        mode: "form",
        title: "API Credentials",
        message: "Enter your deployment token",
        schema: {
          type: "object",
          properties: {
            token: { type: "string", format: "password", title: "Token" },
          },
          required: ["token"],
        },
        source: "acp",
      },
    ],
  };

  const r1 = applyMetisSessionEventsToDesktopState(state, "local", batch1);
  assert.equal(r1.changed, true);
  assert.equal(r1.appliedEvents, 3);
  const sess = state.sessions[0]!;
  assert.equal(sess.plan?.entries.length, 3);
  assert.equal(sess.plan?.entries[1]?.priority, "high");
  assert.equal(sess.configOptions?.length, 2);
  assert.equal(sess.configOptions?.[1]?.currentValue, true);
  assert.equal(sess.status, "question");
  assert.equal(state.pendingQuestionsBySession["s-m2-1"]?.id, "elicit-form-1");
  assert.equal(state.pendingQuestionsBySession["s-m2-1"]?.mode, "form");
  assert.equal(
    state.pendingQuestionsBySession["s-m2-1"]?.schema?.properties.token?.format,
    "password",
  );

  // 2. question_resolved clears form question + url question_request arrives
  const batch2: HostSessionEventsResponse = {
    sessionId: "s-m2-1",
    protocol: "acp",
    lastSeq: 5,
    hasMore: false,
    events: [
      {
        seq: 4,
        sessionId: "s-m2-1",
        protocol: "acp",
        timestampMs: 1_700_000_013_000,
        kind: "question_resolved",
        requestId: "elicit-form-1",
        action: "accept",
        status: "resolved",
      },
      {
        seq: 5,
        sessionId: "s-m2-1",
        protocol: "acp",
        timestampMs: 1_700_000_014_000,
        kind: "question_request",
        requestId: "elicit-url-1",
        mode: "url",
        title: "Sign in to GitHub",
        message: "Complete browser authentication",
        url: "https://github.com/login/device",
        awaitingExternal: true,
        source: "acp",
      },
    ],
  };

  const r2 = applyMetisSessionEventsToDesktopState(state, "local", batch2);
  assert.equal(r2.changed, true);
  assert.equal(state.pendingQuestionsBySession["s-m2-1"]?.id, "elicit-url-1");
  assert.equal(state.pendingQuestionsBySession["s-m2-1"]?.mode, "url");
  assert.equal(
    state.pendingQuestionsBySession["s-m2-1"]?.url,
    "https://github.com/login/device",
  );
  assert.equal(sess.status, "question");

  // 3. question_resolved + plan_update removed clears both cleanly
  const batch3: HostSessionEventsResponse = {
    sessionId: "s-m2-1",
    protocol: "acp",
    lastSeq: 7,
    hasMore: false,
    events: [
      {
        seq: 6,
        sessionId: "s-m2-1",
        protocol: "acp",
        timestampMs: 1_700_000_015_000,
        kind: "question_resolved",
        requestId: "elicit-url-1",
        status: "completed",
      },
      {
        seq: 7,
        sessionId: "s-m2-1",
        protocol: "acp",
        timestampMs: 1_700_000_016_000,
        kind: "plan_update",
        plan: null,
        entries: [],
        removed: true,
      },
    ],
  };

  const r3 = applyMetisSessionEventsToDesktopState(state, "local", batch3);
  assert.equal(r3.changed, true);
  assert.equal(state.pendingQuestionsBySession["s-m2-1"], undefined);
  assert.equal(sess.status, "running");
  assert.equal(sess.plan, null);
});

test("applyMetisSessionEventsToDesktopState handles M3 compaction_update, rich usage + non-USD guard, structured system_notice, turnTelemetry, and quota", () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()] as never;
  state.sessions = [makeSession("s-m3-1", { provider: "acp:claude" })];

  // 1. Rich usage (cache tokens, thoughtTokens, USD cost) + compaction started + structured notices + turnTelemetry + quota
  const batch1: HostSessionEventsResponse = {
    sessionId: "s-m3-1",
    protocol: "acp",
    lastSeq: 4,
    hasMore: false,
    turnTelemetry: {
      tokPerSec: 64.5,
      ttftMs: 420,
      llmMs: 2100,
      toolMs: 850,
      totalMs: 2950,
      outputTokens: 1_200,
      thinkingMs: 600,
    },
    quota: {
      sourceKey: "acp:claude",
      engineId: "claude",
      displayName: "Claude Code",
      source: "acp_protocol",
      status: "ok",
      fetchedAt: 1_700_000_020_000,
      pools: [
        {
          poolId: "session",
          label: "5h Window",
          state: "available",
          meters: [
            {
              meterId: "m1",
              usedPercent: 35,
              remainingPercent: 65,
              status: "ok",
            },
          ],
        },
      ],
    },
    events: [
      {
        seq: 1,
        sessionId: "s-m3-1",
        protocol: "acp",
        timestampMs: 1_700_000_020_000,
        kind: "usage",
        contextUsedTokens: 142_000,
        contextWindowTokens: 200_000,
        inputTokens: 20_000,
        cachedReadTokens: 80_000,
        cachedWriteTokens: 0,
        outputTokens: 1_200,
        thoughtTokens: 4_500,
        costUsd: 0.0042,
        costCurrency: "USD",
      },
      {
        seq: 2,
        sessionId: "s-m3-1",
        protocol: "acp",
        timestampMs: 1_700_000_021_000,
        kind: "compaction_update",
        compactionId: "cmp-1",
        status: "started",
        beforeTokens: 142_000,
      },
      {
        seq: 3,
        sessionId: "s-m3-1",
        protocol: "acp",
        timestampMs: 1_700_000_022_000,
        kind: "system_notice",
        label: "配额提醒",
        title: "速率接近上限",
        detail: "当前 5h 配额已使用 85%",
        severity: "warning",
        code: "RATE_LIMIT_WARN",
        actionUrl: "https://console.example.com/usage",
      },
      {
        seq: 4,
        sessionId: "s-m3-1",
        protocol: "acp",
        timestampMs: 1_700_000_023_000,
        kind: "system_notice",
        label: "unsafe",
        detail: "should strip bad url",
        severity: "info",
        actionUrl: "javascript:alert(1)",
      },
    ],
  };

  const r1 = applyMetisSessionEventsToDesktopState(state, "local", batch1);
  assert.equal(r1.changed, true);
  assert.equal(r1.appliedEvents, 4);

  const sess = state.sessions[0]!;
  assert.equal(sess.telemetry.cacheReadTokens, 80_000);
  assert.equal(sess.telemetry.cacheWriteTokens, 0);
  assert.equal(sess.telemetry.cacheHitPct, 80);
  assert.equal(sess.telemetry.thoughtTokens, 4_500);
  assert.equal(sess.telemetry.costUsd, 0.0042);
  assert.equal(sess.telemetry.costCurrency, "USD");
  assert.equal(sess.telemetry.tokPerSec, 64.5);
  assert.equal(sess.telemetry.ttftMs, 420);
  assert.equal(sess.telemetry.llmMs, 2100);
  assert.equal(sess.telemetry.toolMs, 850);
  assert.equal(sess.telemetry.totalMs, 2950);
  assert.equal(sess.telemetry.thinkingMs, 600);
  assert.equal(state.quotaByNodeSource["local::acp:claude"]?.status, "ok");

  assert.equal(sess.activeCompaction?.compactionId, "cmp-1");
  assert.equal(sess.activeCompaction?.beforeTokens, 142_000);

  const msgs = state.messagesBySession["s-m3-1"] ?? [];
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0]?.systemContext?.severity, "warning");
  assert.equal(msgs[0]?.systemContext?.title, "速率接近上限");
  assert.equal(msgs[0]?.systemContext?.code, "RATE_LIMIT_WARN");
  assert.equal(
    msgs[0]?.systemContext?.actionUrl,
    "https://console.example.com/usage",
  );
  assert.equal(msgs[1]?.systemContext?.severity, "info");
  assert.equal(msgs[1]?.systemContext?.actionUrl, undefined);

  // 2. Compaction completed clears activeCompaction and appends deduplicated timeline record;
  //    switching to non-USD currency clears stale costUsd.
  const batch2: HostSessionEventsResponse = {
    sessionId: "s-m3-1",
    protocol: "acp",
    lastSeq: 6,
    hasMore: false,
    events: [
      {
        seq: 5,
        sessionId: "s-m3-1",
        protocol: "acp",
        timestampMs: 1_700_000_025_000,
        kind: "compaction_update",
        compactionId: "cmp-1",
        status: "completed",
        beforeTokens: 142_000,
        afterTokens: 38_000,
        summary: "保留了核心接口设计与待验证测试清单。",
      },
      {
        seq: 6,
        sessionId: "s-m3-1",
        protocol: "acp",
        timestampMs: 1_700_000_026_000,
        kind: "usage",
        costCurrency: "EUR",
        costUsd: 0.99,
      },
    ],
  };

  const r2 = applyMetisSessionEventsToDesktopState(state, "local", batch2);
  assert.equal(r2.changed, true);
  assert.equal(sess.activeCompaction, null);
  assert.equal(sess.telemetry.costCurrency, "EUR");
  assert.equal(sess.telemetry.costUsd, undefined);

  const compactionMsg = state.messagesBySession["s-m3-1"]?.find(
    (m) => m.compaction?.compactionId === "cmp-1",
  );
  assert.ok(compactionMsg);
  assert.equal(compactionMsg?.compaction?.beforeTokens, 142_000);
  assert.equal(compactionMsg?.compaction?.afterTokens, 38_000);
  assert.equal(
    compactionMsg?.compaction?.summary,
    "保留了核心接口设计与待验证测试清单。",
  );

  // 3. Compaction failed clears activeCompaction and downgrades to warning notice with /compact retry
  const batch3: HostSessionEventsResponse = {
    sessionId: "s-m3-1",
    protocol: "acp",
    lastSeq: 8,
    hasMore: false,
    events: [
      {
        seq: 7,
        sessionId: "s-m3-1",
        protocol: "acp",
        timestampMs: 1_700_000_030_000,
        kind: "compaction_update",
        compactionId: "cmp-2",
        status: "started",
      },
      {
        seq: 8,
        sessionId: "s-m3-1",
        protocol: "acp",
        timestampMs: 1_700_000_031_000,
        kind: "compaction_update",
        compactionId: "cmp-2",
        status: "failed",
        errorMessage: "摘要模型超时",
      },
    ],
  };

  const r3 = applyMetisSessionEventsToDesktopState(state, "local", batch3);
  assert.equal(r3.changed, true);
  assert.equal(sess.activeCompaction, null);
  const failedNotice = state.messagesBySession["s-m3-1"]?.find(
    (m) => m.systemContext?.code === "COMPACTION_FAILED",
  );
  assert.ok(failedNotice);
  assert.equal(failedNotice?.systemContext?.severity, "warning");
  assert.equal(failedNotice?.systemContext?.detail, "摘要模型超时");
  assert.equal(failedNotice?.systemContext?.retryCommand, "/compact");

  // 4. Stuck activeCompaction clears on turn_complete, settled state clears stale approvals/questions/streaming,
  //    and stale cached quota never overwrites a newer snapshot (onlyIfNewer: true)
  const batch4: HostSessionEventsResponse = {
    sessionId: "s-m3-1",
    protocol: "acp",
    lastSeq: 12,
    hasMore: false,
    state: "running",
    quota: {
      sourceKey: "acp:claude",
      engineId: "claude",
      displayName: "Claude Code",
      source: "acp_protocol",
      status: "ok",
      fetchedAt: 1_700_000_099_000,
      pools: [
        {
          poolId: "session",
          label: "5h Window",
          state: "available",
          meters: [{ meterId: "5h", remainingPercent: 88, status: "ok" }],
        },
      ],
    },
    events: [
      {
        seq: 9,
        sessionId: "s-m3-1",
        protocol: "acp",
        timestampMs: 1_700_000_040_000,
        kind: "assistant_delta",
        text: "working...",
      },
      {
        seq: 10,
        sessionId: "s-m3-1",
        protocol: "acp",
        timestampMs: 1_700_000_041_000,
        kind: "compaction_update",
        compactionId: "cmp-orphan",
        status: "started",
      },
      {
        seq: 11,
        sessionId: "s-m3-1",
        protocol: "acp",
        timestampMs: 1_700_000_042_000,
        kind: "permission_request",
        requestId: "perm-stale-1",
        toolName: "bash",
        command: "rm -rf /tmp/demo",
      },
      {
        seq: 12,
        sessionId: "s-m3-1",
        protocol: "acp",
        timestampMs: 1_700_000_043_000,
        kind: "question_request",
        requestId: "q-stale-1",
        mode: "form",
        message: "Confirm?",
      },
    ],
  };
  applyMetisSessionEventsToDesktopState(state, "local", batch4);
  assert.equal(sess.activeCompaction?.compactionId, "cmp-orphan");
  assert.equal(state.pendingApprovalsBySession["s-m3-1"]?.id, "perm-stale-1");
  assert.equal(state.pendingQuestionsBySession["s-m3-1"]?.id, "q-stale-1");
  assert.equal(
    state.quotaByNodeSource["local::acp:claude"]?.pools[0]?.meters[0]
      ?.remainingPercent,
    88,
  );

  // Settled idle response with an older cached quota and turn_complete clears activeCompaction + stale interactions
  const batch5: HostSessionEventsResponse = {
    sessionId: "s-m3-1",
    protocol: "acp",
    lastSeq: 13,
    hasMore: false,
    state: "idle",
    quota: {
      sourceKey: "acp:claude",
      engineId: "claude",
      displayName: "Claude Code",
      source: "acp_protocol",
      status: "ok",
      fetchedAt: 1_700_000_050_000,
      pools: [
        {
          poolId: "session",
          label: "5h Window",
          state: "available",
          meters: [{ meterId: "5h", remainingPercent: 12, status: "warning" }],
        },
      ],
    },
    events: [
      {
        seq: 13,
        sessionId: "s-m3-1",
        protocol: "acp",
        timestampMs: 1_700_000_045_000,
        kind: "turn_complete",
        stopReason: "end_turn",
      },
    ],
  };
  applyMetisSessionEventsToDesktopState(state, "local", batch5);
  assert.equal(sess.activeCompaction, null);
  assert.equal(state.pendingApprovalsBySession["s-m3-1"], undefined);
  assert.equal(state.pendingQuestionsBySession["s-m3-1"], undefined);
  assert.equal(
    state.messagesBySession["s-m3-1"]?.some((m) => m.streaming),
    false,
  );
  // Newer quota (88%) must NOT be overwritten by older cached poll snapshot (12%)
  assert.equal(
    state.quotaByNodeSource["local::acp:claude"]?.pools[0]?.meters[0]
      ?.remainingPercent,
    88,
  );
});

test("applyMetisSessionEventsToDesktopState handles subagent events, rich response metadata, and child diff bumps", () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()] as never;
  state.sessions = [
    makeSession("acp-agy-parent", {
      provider: "acp:agy",
      engineLabel: "Antigravity",
      status: "running",
      cwd: "/repo/metis",
    }),
  ];

  const batch1: HostSessionEventsResponse = {
    sessionId: "acp-agy-parent",
    protocol: "acp",
    lastSeq: 2,
    hasMore: false,
    state: "running",
    subagentTiming: {
      settledMs: 0,
      active: { since: 1_700_000_000_000, through: 1_700_000_002_000 },
    },
    subagentLabel: "Lead Orchestrator",
    subagentName: "orchestrator",
    subagentCanCancel: true,
    events: [
      {
        seq: 1,
        sessionId: "acp-agy-parent",
        protocol: "acp",
        timestampMs: 1_700_000_001_000,
        kind: "subagent",
        childSessionId: "child-uuid-1",
        title: "Codebase Researcher",
        description: "research",
        state: "running",
        subagentMode: "one-shot",
        canCancel: true,
        model: "gemini-4-flash",
        effort: "medium",
        usage: {
          contextUsedTokens: 12_000,
          contextWindowTokens: 100_000,
          inputTokens: 2_000,
          cacheReadTokens: 10_000,
          outputTokens: 500,
        },
      },
    ],
  };

  const r1 = applyMetisSessionEventsToDesktopState(state, "local", batch1);
  assert.equal(r1.changed, true);

  const parent = state.sessions.find((s) => s.id === "acp-agy-parent")!;
  assert.equal(parent.subagentLabel, "Lead Orchestrator");
  assert.equal(parent.subagentName, "orchestrator");
  assert.equal(parent.subagentCanCancel, true);
  assert.equal(parent.subagentTiming?.active?.since, 1_700_000_000_000);
  assert.equal(parent.subagentChildren?.length, 1);
  assert.equal(parent.subagentChildren?.[0]?.id, "acp-agy-sub-child-uuid-1");

  const child = state.sessions.find((s) => s.id === "acp-agy-sub-child-uuid-1");
  assert.ok(child);
  assert.equal(child.origin, "subagent");
  assert.equal(child.parentSessionId, "acp-agy-parent");
  assert.equal(child.subagentLabel, "Codebase Researcher");
  assert.equal(child.subagentName, "research");
  assert.equal(child.subagentCanCancel, true);
  assert.equal(child.model, "gemini-4-flash");
  assert.equal(child.effort, "medium");
  assert.equal(child.status, "running");
  assert.equal(child.telemetry.contextUsedTokens, 12_000);
  assert.equal(child.telemetry.cacheHitPct, 83);

  // Live child transition running -> idle bumps diffRevisionByCwd
  const batch2: HostSessionEventsResponse = {
    sessionId: "acp-agy-parent",
    protocol: "acp",
    lastSeq: 3,
    hasMore: false,
    state: "running",
    events: [
      {
        seq: 3,
        sessionId: "acp-agy-parent",
        protocol: "acp",
        timestampMs: 1_700_000_005_000,
        kind: "subagent",
        childSessionId: "acp-agy-sub-child-uuid-1",
        state: "idle",
        canCancel: false,
      },
    ],
  };
  applyMetisSessionEventsToDesktopState(state, "local", batch2);
  assert.equal(child.status, "idle");
  assert.equal(child.subagentCanCancel, false);
  assert.equal(state.diffRevisionByCwd?.["local::/repo/metis"], 1);
});

test("applyMetisSessionEventsToDesktopState maps user_message attachments and preserves optimistic mediaAttachments", () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()] as never;
  state.sessions = [makeSession("acp-agy-media", { provider: "acp:agy", status: "running" })];
  state.messagesBySession["acp-agy-media"] = [
    {
      id: "u-opt-media",
      seq: 1,
      role: "user",
      content: "",
      mediaAttachments: [
        {
          id: "opt-img-1",
          kind: "image",
          mediaType: "image/png",
          name: "shot.png",
          dataUrl: "data:image/png;base64,iVBORw0KGgo=",
        },
      ],
      timestamp: "10:00",
    },
  ];

  const batch: HostSessionEventsResponse = {
    sessionId: "acp-agy-media",
    protocol: "acp",
    lastSeq: 2,
    hasMore: false,
    state: "running",
    events: [
      {
        seq: 1,
        sessionId: "acp-agy-media",
        protocol: "acp",
        timestampMs: 1_700_000_010_000,
        kind: "user_message",
        text: "",
        attachments: [
          {
            type: "image",
            attachmentId: "att-server-1",
            mediaType: "image/png",
            name: "shot.png",
            bytes: 128,
          },
        ],
      },
      {
        seq: 2,
        sessionId: "acp-agy-media",
        protocol: "acp",
        timestampMs: 1_700_000_011_000,
        kind: "user_message",
        text: "With file",
        attachments: [
          {
            type: "file",
            attachmentId: "att-file-2",
            mediaType: "text/plain",
            name: "notes.txt",
            bytes: 42,
          },
        ],
      },
    ],
  };

  applyMetisSessionEventsToDesktopState(state, "local", batch);
  const msgs = state.messagesBySession["acp-agy-media"] ?? [];
  assert.equal(msgs.length, 2);
  // First message matched optimistic bubble in place and merged optimistic dataUrl onto server attachmentId
  assert.equal(msgs[0]?.renderKey, "u-opt-media");
  assert.equal(msgs[0]?.mediaAttachments?.[0]?.attachmentId, "att-server-1");
  assert.equal(
    msgs[0]?.mediaAttachments?.[0]?.dataUrl,
    "data:image/png;base64,iVBORw0KGgo=",
  );
  // Second message carries file attachment metadata
  assert.equal(msgs[1]?.mediaAttachments?.[0]?.kind, "file");
  assert.equal(msgs[1]?.mediaAttachments?.[0]?.name, "notes.txt");
});

test("applyMetisSessionEventsToDesktopState handles truncated clean rebuild while preserving unmatched trailing optimistic users", () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()] as never;
  state.sessions = [makeSession("acp-agy-trunc", { provider: "acp:agy", status: "running" })];
  state.messagesBySession["acp-agy-trunc"] = [
    {
      id: "stale-old-msg",
      seq: 1,
      role: "assistant",
      content: "Stale partial content",
      timestamp: "09:59",
    },
    {
      id: "u-opt-pending",
      seq: 2,
      role: "user",
      content: "Pending turn 2 prompt",
      timestamp: "10:01",
    },
  ];

  const truncatedResp: HostSessionEventsResponse = {
    sessionId: "acp-agy-trunc",
    protocol: "acp",
    lastSeq: 2,
    hasMore: false,
    truncated: true,
    state: "running",
    events: [
      {
        seq: 1,
        sessionId: "acp-agy-trunc",
        protocol: "acp",
        timestampMs: 1_700_000_020_000,
        kind: "user_message",
        text: "Turn 1 prompt",
      },
      {
        seq: 2,
        sessionId: "acp-agy-trunc",
        protocol: "acp",
        timestampMs: 1_700_000_021_000,
        kind: "assistant_delta",
        text: "Turn 1 reply",
      },
    ],
  };

  const res = applyMetisSessionEventsToDesktopState(state, "local", truncatedResp);
  assert.equal(res.truncated, true);
  assert.equal(res.changed, true);
  const msgs = state.messagesBySession["acp-agy-trunc"] ?? [];
  assert.deepEqual(
    msgs.map((m) => [m.role, m.content]),
    [
      ["user", "Turn 1 prompt"],
      ["assistant", "Turn 1 reply"],
      ["user", "Pending turn 2 prompt"],
    ],
  );
});

test("applyMetisSessionEventsToDesktopState applies full usage telemetry and session_message subagent roles", () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()] as never;
  state.sessions = [
    makeSession("acp-agy-sub-7", {
      provider: "acp:agy",
      origin: "subagent",
      parentSessionId: "acp-agy-p",
      status: "running",
    }),
  ];

  const batch: HostSessionEventsResponse = {
    sessionId: "acp-agy-sub-7",
    protocol: "acp",
    lastSeq: 6,
    hasMore: false,
    state: "idle",
    events: [
      {
        seq: 1,
        sessionId: "acp-agy-sub-7",
        protocol: "acp",
        timestampMs: 1_700_000_030_000,
        kind: "user_message",
        id: "task-1",
        text: "Inspect ",
        subagentRole: "delegated_task",
        isChunk: true,
      },
      {
        seq: 2,
        sessionId: "acp-agy-sub-7",
        protocol: "acp",
        timestampMs: 1_700_000_030_100,
        kind: "user_message",
        id: "task-1",
        text: "bridge files",
        subagentRole: "delegated_task",
        isChunk: true,
      },
      {
        seq: 3,
        sessionId: "acp-agy-sub-7",
        protocol: "acp",
        timestampMs: 1_700_000_031_000,
        kind: "assistant_delta",
        messageId: "reply-1",
        text: "All clear.",
        subagentRole: "child_reply",
      },
      {
        seq: 4,
        sessionId: "acp-agy-sub-7",
        protocol: "acp",
        timestampMs: 1_700_000_032_000,
        kind: "system_notice",
        id: "sys-note-1",
        label: "system",
        detail: "Subagent finished cleanly",
        subagentRole: "system",
      },
      {
        seq: 5,
        sessionId: "acp-agy-sub-7",
        protocol: "acp",
        timestampMs: 1_700_000_032_500,
        kind: "usage",
        contextUsedTokens: 25_000,
        contextWindowTokens: 100_000,
        inputTokens: 5_000,
        outputTokens: 1_200,
        cacheReadTokens: 20_000,
        cacheWriteTokens: 500,
        cacheHitPct: 78,
        tokPerSec: 84.5,
        ttftMs: 310,
        llmMs: 4_200,
        toolMs: 900,
        durationMs: 5_100,
        stopReason: "end_turn",
      },
    ],
  };

  applyMetisSessionEventsToDesktopState(state, "local", batch);
  const msgs = state.messagesBySession["acp-agy-sub-7"] ?? [];
  assert.equal(msgs.length, 3);
  assert.equal(msgs[0]?.role, "user");
  assert.equal(msgs[0]?.content, "Inspect bridge files");
  assert.equal(msgs[1]?.role, "assistant");
  assert.equal(msgs[1]?.content, "All clear.");
  assert.equal(msgs[1]?.streaming, false);
  assert.equal(msgs[2]?.systemContext?.label, "子代理通知");
  assert.equal(msgs[2]?.systemContext?.detail, "Subagent finished cleanly");

  const tel = state.sessions[0]!.telemetry;
  assert.equal(tel.contextUsedTokens, 25_000);
  assert.equal(tel.contextWindow, 100_000);
  assert.equal(tel.contextPct, 25);
  assert.equal(tel.uncachedInputTokens, 5_000);
  assert.equal(tel.outputTokens, 1_200);
  assert.equal(tel.cacheReadTokens, 20_000);
  assert.equal(tel.cacheWriteTokens, 500);
  assert.equal(tel.cacheHitPct, 78);
  assert.equal(tel.tokPerSec, 84.5);
  assert.equal(tel.ttftMs, 310);
  assert.equal(tel.llmMs, 4_200);
  assert.equal(tel.toolMs, 900);
});

test("applyMetisSessionEventsToDesktopState fires side-effect callbacks and guards against resurrecting historical errors on replay", () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()] as never;
  state.activeSessionId = "other-active";
  state.sessions = [
    makeSession("acp-bg-1", {
      provider: "acp:agy",
      status: "idle",
      cwd: "/repo/metis",
    }),
  ];

  const gitRefreshes: string[] = [];
  const commandUpdates: string[] = [];

  // 1. Initial replay (prevAppliedSeq === 0) with historical error must NOT resurrect into state.lastError or flip unread
  const initialReplay: HostSessionEventsResponse = {
    sessionId: "acp-bg-1",
    protocol: "acp",
    lastSeq: 2,
    hasMore: false,
    state: "idle",
    events: [
      {
        seq: 1,
        sessionId: "acp-bg-1",
        protocol: "acp",
        timestampMs: 1_700_000_040_000,
        kind: "user_message",
        text: "Old turn",
      },
      {
        seq: 2,
        sessionId: "acp-bg-1",
        protocol: "acp",
        timestampMs: 1_700_000_041_000,
        kind: "turn_complete",
        stopReason: "error",
        error: "Historical network error",
      },
    ],
  };
  applyMetisSessionEventsToDesktopState(state, "local", initialReplay, {
    onGitRefresh: (_h, _c, sid) => gitRefreshes.push(sid ?? ""),
    onCommandsChanged: (_n, sid) => commandUpdates.push(sid),
  });
  assert.equal(state.lastError, null);
  assert.equal(state.sessions[0]?.unread, false);
  assert.equal(gitRefreshes.length, 0);

  // 2. Truncated replay with historical error must also NOT resurrect into state.lastError
  const truncatedErrorReplay: HostSessionEventsResponse = {
    ...initialReplay,
    truncated: true,
  };
  applyMetisSessionEventsToDesktopState(state, "local", truncatedErrorReplay);
  assert.equal(state.lastError, null);

  // 3. Live non-replay batch: file-modifying tool_call bumps diff, availableCommands fires onCommandsChanged,
  // running -> idle flips unread & fires onGitRefresh, and live turn_complete error sets state.lastError
  state.sessions[0]!.status = "running";
  const liveBatch: HostSessionEventsResponse = {
    sessionId: "acp-bg-1",
    protocol: "acp",
    lastSeq: 5,
    hasMore: false,
    state: "idle",
    availableCommands: [
      {
        name: "review",
        description: "Review diff",
        source: "engine",
        executionKind: "prompt",
      },
    ],
    events: [
      {
        seq: 3,
        sessionId: "acp-bg-1",
        protocol: "acp",
        timestampMs: 1_700_000_050_000,
        kind: "tool_call",
        callId: "edit-1",
        name: "edit_file",
        toolKind: "edit",
        status: "done",
      },
      {
        seq: 4,
        sessionId: "acp-bg-1",
        protocol: "acp",
        timestampMs: 1_700_000_051_000,
        kind: "turn_complete",
        stopReason: "error",
        error: "Live upstream failure",
      },
    ],
  };
  applyMetisSessionEventsToDesktopState(state, "local", liveBatch, {
    onGitRefresh: (_h, _c, sid) => gitRefreshes.push(sid ?? ""),
    onCommandsChanged: (_n, sid) => commandUpdates.push(sid),
  });
  assert.equal(state.diffRevisionByCwd?.["local::/repo/metis"], 2); // 1 from edit_file + 1 from running->idle
  assert.equal(state.sessions[0]?.unread, true);
  assert.deepEqual(gitRefreshes, ["acp-bg-1"]);
  assert.deepEqual(commandUpdates, ["acp-bg-1"]);
  assert.ok(state.lastError);
});

test("applyMetisSessionEventsToDesktopState keeps approval status when permission_request or pendingPermissions is active even if response.state is running", () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()] as never;
  state.sessions = [makeSession("acp-perm-1", { status: "running" })] as never;
  state.activeSessionId = "acp-perm-1";

  const batch: HostSessionEventsResponse = {
    sessionId: "acp-perm-1",
    protocol: "acp",
    lastSeq: 1,
    hasMore: false,
    state: "running",
    events: [
      {
        seq: 1,
        sessionId: "acp-perm-1",
        protocol: "acp",
        timestampMs: 1_700_000_060_000,
        kind: "permission_request",
        requestId: "perm-keep-1",
        toolName: "bash",
        command: "rm -rf build",
        risk: "high",
      },
    ],
  };

  applyMetisSessionEventsToDesktopState(state, "local", batch);
  assert.equal(state.pendingApprovalsBySession["acp-perm-1"]?.id, "perm-keep-1");
  assert.equal(state.sessions[0]?.status, "approval");

  // Explicit empty pendingPermissions clears the approval and allows transition back to running
  const cleared: HostSessionEventsResponse = {
    sessionId: "acp-perm-1",
    protocol: "acp",
    lastSeq: 2,
    hasMore: false,
    state: "running",
    pendingPermissions: [],
    events: [],
  };
  applyMetisSessionEventsToDesktopState(state, "local", cleared);
  assert.equal(state.pendingApprovalsBySession["acp-perm-1"], undefined);
  assert.equal(state.sessions[0]?.status, "running");
});

test("applyMetisSessionEventsToDesktopState binds cursor_update to matching/latest messages, preserves cursorId across streaming finalization, and handles truncated rewind", () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()] as never;
  state.sessions = [
    makeSession("acp-cur-1", {
      provider: "acp:claude-code",
      plan: {
        entries: [{ content: "Old step", status: "in_progress" }],
      },
    }),
  ] as never;
  state.activeSessionId = "acp-cur-1";

  const batch1: HostSessionEventsResponse = {
    sessionId: "acp-cur-1",
    protocol: "acp",
    lastSeq: 5,
    hasMore: false,
    state: "running",
    events: [
      {
        seq: 1,
        sessionId: "acp-cur-1",
        protocol: "acp",
        timestampMs: 1_700_000_100_000,
        kind: "user_message",
        id: "msg-u1",
        text: "First prompt",
      },
      {
        seq: 2,
        sessionId: "acp-cur-1",
        protocol: "acp",
        timestampMs: 1_700_000_100_500,
        kind: "cursor_update",
        cursorId: "cur-u1",
        messageId: "msg-u1",
        turnIndex: 1,
      },
      {
        seq: 3,
        sessionId: "acp-cur-1",
        protocol: "acp",
        timestampMs: 1_700_000_101_000,
        kind: "assistant_delta",
        messageId: "msg-a1",
        text: "Working on it",
      },
      {
        seq: 4,
        sessionId: "acp-cur-1",
        protocol: "acp",
        timestampMs: 1_700_000_101_500,
        kind: "cursor_update",
        cursorId: "cur-a1",
        turnIndex: 1,
      },
      {
        seq: 5,
        sessionId: "acp-cur-1",
        protocol: "acp",
        timestampMs: 1_700_000_102_000,
        kind: "assistant_message",
        id: "msg-a1",
        text: "Done!",
      },
    ],
  };

  const res1 = applyMetisSessionEventsToDesktopState(state, "local", batch1);
  assert.equal(res1.changed, true);
  const msgs1 = state.messagesBySession["acp-cur-1"] ?? [];
  assert.equal(msgs1.length, 2);
  assert.equal(msgs1[0]?.id, "msg-u1");
  assert.equal(msgs1[0]?.cursorId, "cur-u1");
  assert.equal(msgs1[1]?.id, "msg-a1");
  assert.equal(msgs1[1]?.streaming, false);
  // cursorId attached during streaming must survive assistant_message finalization
  assert.equal(msgs1[1]?.cursorId, "cur-a1");
  assert.equal(state.sessions[0]?.latestCursorId, "cur-a1");

  // Rewind causes truncated response with remaining turn 1 user message only + cleared plan
  const rewound: HostSessionEventsResponse = {
    sessionId: "acp-cur-1",
    protocol: "acp",
    lastSeq: 2,
    hasMore: false,
    truncated: true,
    state: "idle",
    plan: null,
    events: [
      {
        seq: 1,
        sessionId: "acp-cur-1",
        protocol: "acp",
        timestampMs: 1_700_000_100_000,
        kind: "user_message",
        id: "msg-u1",
        text: "First prompt",
      },
      {
        seq: 2,
        sessionId: "acp-cur-1",
        protocol: "acp",
        timestampMs: 1_700_000_100_500,
        kind: "cursor_update",
        cursorId: "cur-u1",
        messageId: "msg-u1",
      },
    ],
  };

  const res2 = applyMetisSessionEventsToDesktopState(state, "local", rewound);
  assert.equal(res2.truncated, true);
  assert.equal(state.messagesBySession["acp-cur-1"]?.length, 1);
  assert.equal(state.messagesBySession["acp-cur-1"]?.[0]?.cursorId, "cur-u1");
  assert.equal(state.sessions[0]?.latestCursorId, "cur-u1");
  assert.equal(state.sessions[0]?.plan, null);
});

test("applyMetisSessionEventsToDesktopState keeps explicit messageId cursor_update pending without clobbering prior turns", () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()] as never;
  state.sessions = [
    makeSession("acp-cur-2", {
      provider: "acp:claude-code",
    }),
  ] as never;
  state.activeSessionId = "acp-cur-2";

  // Turn 1 establishes cur-a1 on msg-a1
  applyMetisSessionEventsToDesktopState(state, "local", {
    sessionId: "acp-cur-2",
    protocol: "acp",
    lastSeq: 3,
    hasMore: false,
    state: "idle",
    events: [
      {
        seq: 1,
        sessionId: "acp-cur-2",
        protocol: "acp",
        timestampMs: 1_700_000_200_000,
        kind: "user_message",
        id: "msg-u1",
        text: "Turn 1",
      },
      {
        seq: 2,
        sessionId: "acp-cur-2",
        protocol: "acp",
        timestampMs: 1_700_000_201_000,
        kind: "assistant_message",
        id: "msg-a1",
        text: "Reply 1",
      },
      {
        seq: 3,
        sessionId: "acp-cur-2",
        protocol: "acp",
        timestampMs: 1_700_000_201_100,
        kind: "cursor_update",
        cursorId: "cur-a1",
        messageId: "msg-a1",
      },
    ],
  });

  // Out-of-order cursor_update for msg-a2 arrives BEFORE msg-a2 assistant_delta:
  // must NOT overwrite msg-a1.cursorId, and must attach once msg-a2 streams in.
  applyMetisSessionEventsToDesktopState(state, "local", {
    sessionId: "acp-cur-2",
    protocol: "acp",
    lastSeq: 5,
    hasMore: false,
    state: "running",
    events: [
      {
        seq: 4,
        sessionId: "acp-cur-2",
        protocol: "acp",
        timestampMs: 1_700_000_202_000,
        kind: "cursor_update",
        cursorId: "cur-a2",
        messageId: "msg-a2",
      },
      {
        seq: 5,
        sessionId: "acp-cur-2",
        protocol: "acp",
        timestampMs: 1_700_000_202_500,
        kind: "assistant_delta",
        messageId: "msg-a2",
        text: "Reply 2",
      },
    ],
  });

  const msgs = state.messagesBySession["acp-cur-2"] ?? [];
  assert.equal(msgs.length, 3);
  assert.equal(msgs[1]?.id, "msg-a1");
  assert.equal(msgs[1]?.cursorId, "cur-a1");
  assert.equal(msgs[2]?.id, "msg-a2");
  assert.equal(msgs[2]?.cursorId, "cur-a2");
  assert.equal(state.sessions[0]?.latestCursorId, "cur-a2");
});

test("M7 artifact_update updates session.artifacts, sets hasUnreadArtifacts, attaches changed artifacts onto latest assistant message (Scheme B), and syncs response.artifacts", () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()] as never;
  state.sessions = [
    makeSession("acp-art-1", {
      provider: "acp:agy",
      engineLabel: "Antigravity",
      status: "running",
    }),
  ];

  const planV1 = {
    id: "art-plan",
    sessionId: "acp-art-1",
    name: "implementation_plan.md",
    relativePath: "implementation_plan.md",
    kind: "markdown" as const,
    title: "M7 实现计划",
    bytes: 1200,
    updatedAtMs: 1_700_000_300_000,
    revision: "1",
    mimeType: "text/markdown",
    source: "agy-brain" as const,
  };
  const planV2 = {
    ...planV1,
    bytes: 1560,
    updatedAtMs: 1_700_000_305_000,
    revision: "2",
  };
  const diagramV1 = {
    id: "art-arch",
    sessionId: "acp-art-1",
    name: "architecture.svg",
    relativePath: "diagrams/architecture.svg",
    kind: "image" as const,
    title: "架构图",
    bytes: 4200,
    updatedAtMs: 1_700_000_306_000,
    revision: "1",
    mimeType: "image/svg+xml",
    source: "agy-brain" as const,
  };

  // 1. Assistant streams + first artifact_update arrives with changedIds
  const r1 = applyMetisSessionEventsToDesktopState(state, "local", {
    sessionId: "acp-art-1",
    protocol: "acp",
    lastSeq: 3,
    hasMore: false,
    state: "running",
    events: [
      {
        seq: 1,
        sessionId: "acp-art-1",
        protocol: "acp",
        timestampMs: 1_700_000_299_000,
        kind: "user_message",
        id: "u-1",
        text: "请制定 M7 方案",
      },
      {
        seq: 2,
        sessionId: "acp-art-1",
        protocol: "acp",
        timestampMs: 1_700_000_299_500,
        kind: "assistant_delta",
        messageId: "a-1",
        text: "已生成方案文档。",
      },
      {
        seq: 3,
        sessionId: "acp-art-1",
        protocol: "acp",
        timestampMs: 1_700_000_300_000,
        kind: "artifact_update",
        artifacts: [planV1],
        changedIds: ["art-plan"],
      },
    ],
  });

  assert.equal(r1.changed, true);
  const sess = state.sessions[0]!;
  assert.equal(sess.artifactCount, 1);
  assert.equal(sess.artifacts?.length, 1);
  assert.equal(sess.artifacts?.[0]?.revision, "1");
  assert.equal(sess.hasUnreadArtifacts, true);

  const a1 = state.messagesBySession["acp-art-1"]?.find((m) => m.id === "a-1");
  assert.equal(a1?.artifacts?.length, 1);
  assert.equal(a1?.artifacts?.[0]?.id, "art-plan");
  assert.equal(a1?.artifacts?.[0]?.revision, "1");

  // User clears unread flag
  sess.hasUnreadArtifacts = false;

  // 2. Subsequent artifact_update updates plan revision to 2 and adds diagramV1 (dedup by id)
  const r2 = applyMetisSessionEventsToDesktopState(state, "local", {
    sessionId: "acp-art-1",
    protocol: "acp",
    lastSeq: 4,
    hasMore: false,
    state: "idle",
    events: [
      {
        seq: 4,
        sessionId: "acp-art-1",
        protocol: "acp",
        timestampMs: 1_700_000_306_000,
        kind: "artifact_update",
        artifacts: [planV2, diagramV1],
        changedIds: ["art-plan", "art-arch"],
      },
    ],
  });
  assert.equal(r2.changed, true);
  assert.equal(sess.artifactCount, 2);
  assert.equal(sess.hasUnreadArtifacts, true);
  assert.equal(a1?.artifacts?.length, 2);
  assert.equal(a1?.artifacts?.[0]?.id, "art-plan");
  assert.equal(a1?.artifacts?.[0]?.revision, "2");
  assert.equal(a1?.artifacts?.[1]?.id, "art-arch");

  // 3. Replay batch (isReplay: true) must NOT spuriously set hasUnreadArtifacts
  const replayState = buildInitialLiveSnapshot();
  replayState.hosts = [makeHost()] as never;
  replayState.sessions = [makeSession("acp-art-replay")];
  applyMetisSessionEventsToDesktopState(
    replayState,
    "local",
    {
      sessionId: "acp-art-replay",
      protocol: "acp",
      lastSeq: 2,
      hasMore: false,
      state: "idle",
      events: [
        {
          seq: 1,
          sessionId: "acp-art-replay",
          protocol: "acp",
          timestampMs: 1_700_000_310_000,
          kind: "assistant_message",
          id: "a-r1",
          text: "历史回复",
        },
        {
          seq: 2,
          sessionId: "acp-art-replay",
          protocol: "acp",
          timestampMs: 1_700_000_311_000,
          kind: "artifact_update",
          artifacts: [planV1],
          changedIds: ["art-plan"],
        },
      ],
    },
    { isReplay: true },
  );
  assert.equal(replayState.sessions[0]?.artifactCount, 1);
  assert.notEqual(replayState.sessions[0]?.hasUnreadArtifacts, true);
  assert.equal(
    replayState.messagesBySession["acp-art-replay"]?.[0]?.artifacts?.[0]?.id,
    "art-plan",
  );

  // 4. Top-level response.artifacts & artifactCount sync without artifact_update event
  const syncState = buildInitialLiveSnapshot();
  syncState.hosts = [makeHost()] as never;
  syncState.sessions = [makeSession("acp-art-sync")];
  const rSync = applyMetisSessionEventsToDesktopState(syncState, "local", {
    sessionId: "acp-art-sync",
    protocol: "acp",
    lastSeq: 0,
    hasMore: false,
    artifacts: [planV2],
    artifactCount: 1,
    events: [],
  });
  assert.equal(rSync.changed, true);
  assert.equal(syncState.sessions[0]?.artifactCount, 1);
  assert.equal(syncState.sessions[0]?.artifacts?.[0]?.id, "art-plan");
});
