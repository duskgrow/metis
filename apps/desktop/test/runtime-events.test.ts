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

  // A truncated resync replay updates ID-less assistant_message in place without duplicating it
  const truncatedBatch: HostSessionEventsResponse = {
    sessionId: "s-idem",
    protocol: "dsh",
    lastSeq: 4,
    hasMore: false,
    truncated: true,
    events: [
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
