import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z]+$/i.test(specifier) &&
      context.parentURL?.includes("/renderer/bridge/")
    ) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) {
        return {
          url: pathToFileURL(fileURLToPath(candidate)).href,
          shortCircuit: true,
        };
      }
    }
    return nextResolve(specifier, context);
  },
});

const { formatUserError } =
  await import("../renderer/bridge/error-messages.ts");
const { extractSessionError, extractTurnEndError, normalizeChatHistory } =
  await import("../renderer/bridge/dsh-event-normalizers.ts");
const {
  diffRevisionKey,
  normalizeConfigurableProviders,
  normalizeSessions,
  normalizeSettingsDescribe,
  normalizeWorkspaceDiff,
  normalizeWorkspaces,
} = await import("../renderer/bridge/dsh-normalizers.ts");
const {
  applyProjectionsToTelemetry,
  extractActiveQuestionFromProjections,
  formatTokenCount,
  normalizeQuestionPayload,
} = await import("../renderer/bridge/dsh-telemetry.ts");
const { applyElectronStreamBatch } =
  await import("../renderer/bridge/electron-stream.ts");
const { buildInitialLiveSnapshot } =
  await import("../renderer/bridge/electron-hydrate.ts");
const { createElectronSessionActions } =
  await import("../renderer/bridge/electron-session-actions.ts");

const noopHooks = {
  onCoordinator: () => {},
  onHydrateNode: () => {},
  onRefreshModelsAndSettings: () => {},
};

test("formatUserError translates known upstream/network/RPC errors and cleans fallbacks", () => {
  const cases: ReadonlyArray<readonly [string | null, string]> = [
    [
      "directoryPicker.pick needs the native capability",
      "无法调用系统文件夹选择窗，请通过目录浏览选择项目路径。",
    ],
    [
      "REMOTE_BROWSE_REQUIRED",
      "无法调用系统文件夹选择窗，请通过目录浏览选择项目路径。",
    ],
    [
      "Session has no provider/model configured",
      "当前尚未配置可用模型或 API Key，请先在「设置 → 模型」中完成配置。",
    ],
    [
      "MISSING_CREDENTIAL: anthropic",
      "当前尚未配置可用模型或 API Key，请先在「设置 → 模型」中完成配置。",
    ],
    [
      "HTTP 401 Unauthorized: invalid api key",
      "当前尚未配置可用模型或 API Key，请先在「设置 → 模型」中完成配置。",
    ],
    [
      "workspace/not-found: /tmp/missing",
      "未找到对应项目目录，请重新添加项目工作区。",
    ],
    [
      "connect ECONNREFUSED 127.0.0.1:4096",
      "当前主机未连接，请检查主机状态后重试。",
    ],
    ["NODE_OFFLINE", "当前主机未连接，请检查主机状态后重试。"],
    ["workspace/session-active", "该会话正在运行，请先停止后再归档。"],
    [
      "Error invoking remote method 'metis:chat:send': RpcError: rate limited\n    at foo.js:12:3",
      "rate limited",
    ],
    ["", "操作失败，请稍后重试。"],
    [null, "操作失败，请稍后重试。"],
  ];
  for (const [raw, expected] of cases)
    assert.equal(formatUserError(raw), expected);
});

test("normalizeChatHistory parses DSH user/message, assistant/message, tool/result, and turn/end error", () => {
  const history = normalizeChatHistory({
    events: [
      {
        seq: 1,
        type: "user/message",
        data: { content: [{ type: "text", text: "检查 git 状态" }] },
      },
      {
        seq: 2,
        type: "assistant/message",
        data: {
          message: {
            content: [
              { type: "thinking", thinking: "先执行 git status" },
              { type: "text", text: "我来检查当前仓库状态。" },
              {
                type: "tool_use",
                id: "tc-1",
                name: "bash",
                input: { command: "git status" },
              },
              {
                type: "tool-call",
                id: "tc-2",
                name: "read_file",
                arguments: { path: "README.md" },
              },
            ],
          },
        },
      },
      {
        seq: 3,
        type: "tool/result",
        data: { toolCallId: "tc-1", content: "On branch main", isError: false },
      },
      {
        seq: 4,
        type: "turn/end",
        data: {
          reason: {
            kind: "error",
            error: { code: "MISSING_CREDENTIAL", message: "no provider/model" },
          },
        },
      },
    ],
  });
  assert.equal(history.length, 3);
  assert.equal(history[0]?.role, "user");
  assert.equal(history[0]?.content, "检查 git 状态");
  assert.equal(history[1]?.role, "assistant");
  assert.equal(history[1]?.content, "我来检查当前仓库状态。");
  assert.equal(history[1]?.thinking, "先执行 git status");
  assert.equal(history[1]?.toolCalls?.length, 2);
  assert.equal(history[1]?.toolCalls?.[0]?.outputPreview, "On branch main");
  assert.match(history[1]?.toolCalls?.[1]?.inputPreview ?? "", /README\.md/);
  assert.match(history[2]?.content ?? "", /当前尚未配置可用模型或 API Key/);
});

test("normalizeChatHistory reads DSH records[], renders internal system-reminder as collapsible systemContext, separates reasoning from text, and preserves ordered turn blocks", () => {
  const sampleTime = new Date(2026, 11, 12, 23, 18, 0).getTime();
  const history = normalizeChatHistory({
    cursor: 12,
    hasMore: false,
    records: [
      {
        type: "event",
        event: {
          seq: 4,
          time: sampleTime,
          type: "user/message",
          data: {
            source: { kind: "runtime-context", form: "instructions" },
            content: [
              {
                type: "text",
                text: "<system-reminder>\nInstructions from: AGENTS.md\n</system-reminder>",
              },
            ],
          },
        },
      },
      {
        type: "event",
        event: {
          seq: 5,
          time: sampleTime,
          type: "user/message",
          data: {
            source: { kind: "user" },
            content: [{ type: "text", text: "测试连接" }],
          },
        },
      },
      {
        type: "event",
        event: {
          seq: 6,
          time: sampleTime,
          type: "assistant/message",
          data: {
            message: {
              content: [
                {
                  type: "reasoning",
                  text: "Let me inspect the workspace first.",
                },
                {
                  type: "tool-call",
                  id: "tc-bash",
                  name: "bash",
                  arguments: JSON.stringify({
                    description: "Check dir",
                    command: "pwd",
                  }),
                },
              ],
            },
          },
        },
      },
      {
        type: "event",
        event: {
          seq: 7,
          time: sampleTime,
          type: "tool/result",
          data: {
            toolCallId: "tc-bash",
            content: "/home/duskgrow/project/metis",
            isError: false,
          },
        },
      },
      {
        type: "event",
        event: {
          seq: 8,
          time: sampleTime,
          type: "assistant/message",
          data: {
            message: {
              content: [
                {
                  type: "reasoning",
                  text: "Workspace looks clean, ready to reply.",
                },
                { type: "text", text: "连接正常 ✅" },
              ],
            },
          },
        },
      },
    ],
  });
  assert.equal(history.length, 3);
  assert.equal(history[0]?.systemContext?.label, "工作区指令 · AGENTS.md");
  assert.equal(history[1]?.role, "user");
  assert.equal(history[1]?.content, "测试连接");
  assert.equal(history[1]?.seq, 5);
  assert.equal(history[1]?.timestamp, "23:18");
  const reply = history[2];
  assert.equal(reply?.role, "assistant");
  assert.equal(reply?.seq, 8);
  assert.equal(reply?.timestamp, "23:18");
  assert.equal(reply?.content, "连接正常 ✅");
  assert.deepEqual(
    reply?.blocks?.map((b) => b.kind),
    ["reasoning", "tools", "reasoning", "text"],
  );
  assert.equal(reply?.toolCalls?.[0]?.summary, "Check dir · pwd");
  assert.equal(
    reply?.toolCalls?.[0]?.outputPreview,
    "/home/duskgrow/project/metis",
  );
});

test("extractTurnEndError and extractSessionError handle object and 2-element array payloads", () => {
  assert.equal(
    extractTurnEndError({
      type: "turn/end",
      data: { reason: { kind: "error", error: { message: "HTTP 401" } } },
    }),
    "当前尚未配置可用模型或 API Key，请先在「设置 → 模型」中完成配置。",
  );
  assert.equal(
    extractTurnEndError({
      type: "turn/end",
      data: { reason: { kind: "completed" } },
    }),
    null,
  );
  assert.equal(
    extractSessionError([
      "sess-1",
      { message: "Session has no provider/model configured" },
    ]),
    "当前尚未配置可用模型或 API Key，请先在「设置 → 模型」中完成配置。",
  );
  assert.equal(
    extractSessionError({ message: "workspace/not-found" }),
    "未找到对应项目目录，请重新添加项目工作区。",
  );
});

test("applyElectronStreamBatch handles assistant-stream frames, turn/end error, and session.error arrays", () => {
  const state = buildInitialLiveSnapshot();
  state.sessions.push({
    id: "s-1",
    title: "Test",
    hostId: "local",
    hostName: "本机",
    isRemote: false,
    project: "metis",
    cwd: "/repo",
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
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: "",
    },
  });
  applyElectronStreamBatch(
    {
      seq: 1,
      flushedAt: 1000,
      events: [
        {
          type: "session.event",
          nodeId: "local",
          sessionId: "s-1",
          timestamp: 1000,
          payload: {
            type: "event",
            event: {
              type: "assistant-stream",
              frame: { type: "chunk", chunk: { delta: "你好，" } },
            },
          },
        },
        {
          type: "conversation.delta",
          nodeId: "local",
          sessionId: "s-1",
          timestamp: 1001,
          payload: { delta: "世界" },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(state.messagesBySession["s-1"]?.[0]?.content, "你好，世界");
  assert.equal(state.messagesBySession["s-1"]?.[0]?.streaming, true);

  applyElectronStreamBatch(
    {
      seq: 2,
      flushedAt: 1010,
      events: [
        {
          type: "session.event",
          nodeId: "local",
          sessionId: "s-1",
          timestamp: 1010,
          payload: {
            type: "event",
            event: {
              type: "turn/end",
              data: {
                reason: { kind: "error", error: { code: "ECONNREFUSED" } },
              },
            },
          },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(state.sessions[0]?.status, "idle");
  assert.equal(state.messagesBySession["s-1"]?.[0]?.streaming, false);
  assert.equal(state.lastError, "当前主机未连接，请检查主机状态后重试。");
  assert.match(
    state.messagesBySession["s-1"]?.[1]?.content ?? "",
    /执行失败：当前主机未连接/,
  );

  state.lastError = null;
  state.sessions[0]!.status = "running";
  applyElectronStreamBatch(
    {
      seq: 3,
      flushedAt: 1020,
      events: [
        {
          type: "session.error",
          nodeId: "local",
          timestamp: 1020,
          payload: ["s-1", { message: "Session has no provider/model" }],
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(state.sessions[0]?.status, "idle");
  assert.equal(
    state.lastError,
    "当前尚未配置可用模型或 API Key，请先在「设置 → 模型」中完成配置。",
  );
});

test("normalizeSettingsDescribe excludes autoGenerate=false and ui-*/llm-* noise and maps Chinese titles", () => {
  const schemas = normalizeSettingsDescribe({
    namespaces: [
      { ns: "ui-theme", autoGenerate: false, schema: { dict: {} }, value: {} },
      { ns: "ui-layout", schema: { dict: {} }, value: {} },
      { ns: "locale", autoGenerate: false, schema: { dict: {} }, value: {} },
      { ns: "llm-pi-ai", autoGenerate: false, schema: { dict: {} }, value: {} },
      { ns: "agent-default-model", schema: { dict: {} }, value: {} },
      { ns: "permission", schema: { dict: {} }, value: {} },
      { ns: "agent-preset-registry", schema: { dict: {} }, value: {} },
      {
        ns: "mcp-manager",
        autoGenerate: true,
        schema: { dict: {} },
        value: {},
      },
      {
        ns: "bash-sandbox",
        autoGenerate: true,
        schema: { dict: {} },
        value: {},
      },
      { ns: "agent-loop", autoGenerate: true, schema: { dict: {} }, value: {} },
      { ns: "subagent", autoGenerate: true, schema: { dict: {} }, value: {} },
      { ns: "web", autoGenerate: true, schema: { dict: {} }, value: {} },
      {
        ns: "custom-team-plugin",
        autoGenerate: true,
        schema: {
          meta: { title: "Team Plugin", description: "Custom" },
          dict: {},
        },
        value: {},
      },
    ],
  });
  assert.deepEqual(
    schemas.map((s) => s.namespace),
    [
      "mcp-manager",
      "bash-sandbox",
      "agent-loop",
      "subagent",
      "web",
      "custom-team-plugin",
    ],
  );
  assert.equal(schemas[0]?.title, "MCP 工具服务");
  assert.equal(schemas[1]?.title, "命令执行沙箱");
  assert.equal(schemas[2]?.title, "运行轮次与限制");
  assert.equal(schemas[3]?.title, "子智能体");
  assert.equal(schemas[4]?.title, "联网搜索与抓取");
  assert.equal(schemas[5]?.title, "Team Plugin");
});

test("normalizeConfigurableProviders surfaces custom llm-pi-ai providers and sendMessage guards 0 models", async () => {
  const providers = normalizeConfigurableProviders(
    [],
    {
      namespaces: [
        {
          ns: "llm-pi-ai",
          value: {
            providers: {
              mygateway: {
                displayName: "My Gateway",
                api: "openai-completions",
                baseURL: "https://gw.example/v1",
                apiKeyEnv: "CUSTOM_MYGATEWAY_API_KEY",
                models: [{ id: "gpt-4.1" }],
              },
            },
          },
        },
      ],
    },
    { CUSTOM_MYGATEWAY_API_KEY: { configured: true } },
  );
  assert.equal(providers.length, 1);
  assert.equal(providers[0]?.isCustom, true);
  assert.equal(providers[0]?.api, "openai-completions");
  assert.equal(providers[0]?.hasKey, true);

  const state = buildInitialLiveSnapshot();
  state.modelCatalogByNode["local"] = [];
  let sendCalled = false;
  const actions = createElectronSessionActions({
    api: {
      chat: {
        history: async () => ({ ok: true }),
        send: async () => {
          sendCalled = true;
          return { ok: true };
        },
        steer: async () => ({ ok: true }),
        queue: async () => ({ ok: true }),
        abort: async () => ({ ok: true }),
        exportMarkdown: async () => ({ ok: true }),
      },
    },
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => undefined,
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });
  await actions.sendMessage("s-1", "hello");
  assert.equal(sendCalled, false);
  assert.equal(
    state.lastError,
    "当前尚未配置可用模型或 API Key，请先在「设置 → 模型」中完成配置。",
  );
});

test("multi-step streaming preserves committed blocks across steps, keeps running on assistant.stepEnd, and computes turn elapsedMs", () => {
  const state = buildInitialLiveSnapshot();
  state.sessions.push({
    id: "s-ms",
    title: "Multi-step",
    hostId: "local",
    hostName: "本机",
    isRemote: false,
    project: "metis",
    cwd: "/repo",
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
      contextTokens: "",
    },
  });
  const emit = (
    seq: number,
    events: Parameters<typeof applyElectronStreamBatch>[0]["events"],
  ) =>
    applyElectronStreamBatch(
      { seq, flushedAt: 10_000 + seq * 100, events },
      state,
      noopHooks,
    );

  emit(1, [
    {
      type: "session.event",
      nodeId: "local",
      sessionId: "s-ms",
      timestamp: 10_000,
      payload: { type: "event", event: { type: "turn/start", time: 10_000 } },
    },
    {
      type: "conversation.delta",
      nodeId: "local",
      sessionId: "s-ms",
      timestamp: 10_100,
      payload: { deltaKind: "reasoning", reasoningDelta: "Step 1 think" },
    },
    {
      type: "conversation.delta",
      nodeId: "local",
      sessionId: "s-ms",
      timestamp: 10_200,
      payload: {
        deltaKind: "tool-call",
        tool: {
          type: "tool-call",
          id: "tc-1",
          name: "read_file",
          arguments: { path: "a.ts" },
        },
      },
    },
  ]);
  assert.equal(state.sessions[0]?.status, "running");

  emit(2, [
    {
      type: "session.event",
      nodeId: "local",
      sessionId: "s-ms",
      timestamp: 10_500,
      payload: {
        type: "event",
        event: {
          seq: 10,
          type: "assistant/message",
          data: {
            message: {
              content: [
                { type: "reasoning", text: "Step 1 think" },
                {
                  type: "tool-call",
                  id: "tc-1",
                  name: "read_file",
                  arguments: { path: "a.ts" },
                },
              ],
            },
          },
        },
      },
    },
    {
      type: "assistant.stepEnd",
      nodeId: "local",
      sessionId: "s-ms",
      timestamp: 10_510,
      payload: { type: "end", outcome: { kind: "committed" } },
    },
    {
      type: "session.event",
      nodeId: "local",
      sessionId: "s-ms",
      timestamp: 10_800,
      payload: {
        type: "event",
        event: {
          seq: 11,
          type: "tool/result",
          data: {
            toolCallId: "tc-1",
            content: "file a content",
            isError: false,
            durationMs: 42,
          },
        },
      },
    },
  ]);
  assert.equal(state.sessions[0]?.status, "running");

  emit(3, [
    {
      type: "conversation.delta",
      nodeId: "local",
      sessionId: "s-ms",
      timestamp: 11_000,
      payload: { deltaKind: "reasoning", reasoningDelta: "Step 2 think" },
    },
    {
      type: "conversation.delta",
      nodeId: "local",
      sessionId: "s-ms",
      timestamp: 11_100,
      payload: {
        deltaKind: "tool-call",
        tool: {
          type: "tool-call",
          id: "tc-2",
          name: "bash",
          arguments: { command: "pnpm test" },
        },
      },
    },
    {
      type: "session.event",
      nodeId: "local",
      sessionId: "s-ms",
      timestamp: 11_500,
      payload: {
        type: "event",
        event: {
          seq: 12,
          type: "assistant/message",
          data: {
            message: {
              content: [
                { type: "reasoning", text: "Step 2 think" },
                {
                  type: "tool-call",
                  id: "tc-2",
                  name: "bash",
                  arguments: { command: "pnpm test" },
                },
              ],
            },
          },
        },
      },
    },
    {
      type: "assistant.stepEnd",
      nodeId: "local",
      sessionId: "s-ms",
      timestamp: 11_510,
      payload: { type: "end", outcome: { kind: "committed" } },
    },
    {
      type: "session.event",
      nodeId: "local",
      sessionId: "s-ms",
      timestamp: 12_000,
      payload: {
        type: "event",
        event: {
          seq: 13,
          type: "tool/result",
          data: {
            toolCallId: "tc-2",
            content: "all passed",
            isError: false,
            durationMs: 120,
          },
        },
      },
    },
  ]);
  assert.equal(state.sessions[0]?.status, "running");
  const midMsg = state.messagesBySession["s-ms"]?.[0];
  assert.deepEqual(
    midMsg?.blocks?.map((b) => b.kind),
    ["reasoning", "tools", "reasoning", "tools"],
  );

  emit(4, [
    {
      type: "conversation.delta",
      nodeId: "local",
      sessionId: "s-ms",
      timestamp: 13_000,
      payload: { deltaKind: "text", delta: "全部完成" },
    },
    {
      type: "session.event",
      nodeId: "local",
      sessionId: "s-ms",
      timestamp: 14_000,
      payload: {
        type: "event",
        event: {
          seq: 14,
          type: "assistant/message",
          data: { message: { content: [{ type: "text", text: "全部完成" }] } },
        },
      },
    },
    {
      type: "session.event",
      nodeId: "local",
      sessionId: "s-ms",
      timestamp: 14_500,
      payload: {
        type: "event",
        event: {
          seq: 15,
          type: "turn/end",
          time: 14_500,
          data: { reason: { kind: "completed" } },
        },
      },
    },
  ]);
  assert.equal(state.sessions[0]?.status, "idle");
  const finalMsg = state.messagesBySession["s-ms"]?.[0];
  assert.equal(finalMsg?.elapsedMs, 4500);
  assert.equal(finalMsg?.content, "全部完成");
  assert.deepEqual(
    finalMsg?.blocks?.map((b) => b.kind),
    ["reasoning", "tools", "reasoning", "tools", "text"],
  );
  assert.equal(finalMsg?.toolCalls?.[0]?.outputPreview, "file a content");
  assert.equal(finalMsg?.toolCalls?.[1]?.outputPreview, "all passed");
});

test("applyProjectionsToTelemetry maps real DSH projections and preserves TPS when idle", () => {
  assert.equal(formatTokenCount(1240), "1.2k");
  assert.equal(formatTokenCount(48200), "48.2k");
  assert.equal(formatTokenCount(1_048_576), "1.0M");
  const t = {
    hostName: "local",
    branch: "main",
    mcpConnected: 1,
    backgroundJobs: 0,
    tokPerSec: 0,
    cacheHitPct: 0,
    contextPct: 0,
    contextTokens: "",
  };
  const ok = applyProjectionsToTelemetry(t, {
    contextPressure: { contextWindow: 1_048_576, projectedTokens: 104_858 },
    contextBreakdown: {
      systemTokens: 12_000,
      toolsTokens: 18_500,
      messageTokens: 74_358,
    },
    tokenUsage: {
      uncachedInputTokens: 10_000,
      cacheReadTokens: 80_000,
      cacheWriteTokens: 10_000,
      outputTokens: 4_200,
    },
    sessionStats: {
      decodeTokens: 420,
      decodeMs: 5000,
      ttftMs: 1200,
      ttftSteps: 3,
      llmMs: 8400,
      toolMs: 1100,
    },
  });
  assert.equal(ok, true);
  assert.equal(t.contextWindow, 1_048_576);
  assert.equal(t.contextUsedTokens, 104_858);
  assert.equal(t.contextTokens, "104.9k");
  assert.equal(t.contextPct, 10);
  assert.equal(t.systemTokens, 12_000);
  assert.equal(t.toolsTokens, 18_500);
  assert.equal(t.messageTokens, 74_358);
  assert.equal(t.cacheHitPct, 80);
  assert.equal(t.tokPerSec, 84);
  assert.equal(t.ttftMs, 400);
  assert.equal(t.llmMs, 8400);
  assert.equal(t.toolMs, 1100);

  applyProjectionsToTelemetry(t, {
    sessionStats: { decodeTokens: 0, decodeMs: 0, llmMs: 8400, toolMs: 1100 },
  });
  assert.equal(t.tokPerSec, 84);
});

test("normalizeChatHistory unpacks nested upstream tool/result, computes durationMs, preserves long output, and keeps parallel calls isolated", () => {
  const longOutput = Array.from(
    { length: 20 },
    (_, i) => `line-${i + 1}: ${"x".repeat(60)}`,
  ).join("\n");
  const records = [
    {
      type: "event",
      event: {
        seq: 1,
        time: 20_000,
        type: "user/message",
        data: {
          source: { kind: "user" },
          content: [{ type: "text", text: "并行运行两个工具" }],
        },
      },
    },
    {
      type: "event",
      event: {
        seq: 2,
        time: 20_100,
        type: "assistant/message",
        data: {
          message: {
            role: "assistant",
            content: [
              {
                type: "tool-call",
                id: "call-a",
                name: "bash",
                input: { command: "cat big.log" },
              },
              {
                type: "tool-call",
                id: "call-b",
                name: "bash",
                input: { command: "false" },
              },
            ],
          },
        },
      },
    },
    // call-b finishes first with nested data.message + isError + empty content + data.error + data.meta.exitCode
    {
      type: "event",
      event: {
        seq: 3,
        time: 20_450,
        type: "tool/result",
        data: {
          turn: 1,
          step: 1,
          message: {
            id: "tm-b",
            role: "tool",
            source: { kind: "tool", callId: "call-b" },
            toolCallId: "call-b",
            content: [],
            isError: true,
          },
          error: { reason: "Permission denied on /etc/shadow" },
          meta: { exitCode: 13 },
        },
      },
    },
    // call-a finishes second with long text + image ContentBlock[]
    {
      type: "event",
      event: {
        seq: 4,
        time: 21_350,
        type: "tool/result",
        data: {
          turn: 1,
          step: 1,
          message: {
            id: "tm-a",
            role: "tool",
            source: { kind: "tool", callId: "call-a" },
            toolCallId: "call-a",
            content: [
              { type: "text", text: longOutput },
              { type: "image", mimeType: "image/png" },
            ],
            isError: false,
          },
        },
      },
    },
  ];

  const history = normalizeChatHistory({ records });
  assert.equal(history.length, 2);
  const assistant = history[1];
  assert.equal(assistant?.toolCalls?.length, 2);
  const toolA = assistant?.toolCalls?.[0];
  const toolB = assistant?.toolCalls?.[1];
  assert.equal(toolA?.id, "call-a");
  assert.equal(toolA?.status, "done");
  assert.equal(toolA?.durationMs, 1250);
  assert.ok(
    (toolA?.outputPreview?.length ?? 0) > 1000,
    "should not truncate at 320 chars",
  );
  assert.match(toolA?.outputPreview ?? "", /line-20:/);
  assert.match(toolA?.outputPreview ?? "", /\[image: image\/png\]/);

  assert.equal(toolB?.id, "call-b");
  assert.equal(toolB?.status, "error");
  assert.equal(toolB?.durationMs, 350);
  assert.equal(toolB?.exitCode, 13);
  assert.equal(toolB?.outputPreview, "Permission denied on /etc/shadow");

  // Unmatched tool stays running when isRunning=true, settles to done when isRunning=false
  const inFlight = normalizeChatHistory(
    { records: records.slice(0, 2) },
    undefined,
    { isRunning: true },
  );
  assert.equal(inFlight[1]?.toolCalls?.[0]?.status, "running");
  assert.equal(inFlight[1]?.toolCalls?.[1]?.status, "running");
  const settled = normalizeChatHistory({ records: records.slice(0, 2) });
  assert.equal(settled[1]?.toolCalls?.[0]?.status, "done");
  assert.equal(settled[1]?.toolCalls?.[1]?.status, "done");
});

test("normalizeSessions falls back to 新会话 instead of directory basename when title is missing", () => {
  const host = {
    id: "local",
    name: "本机",
    isLocal: true,
    status: "online" as const,
    endpoint: "local",
    projects: ["metis"],
    pendingCount: 0,
    runningCount: 0,
  };
  const ws = normalizeWorkspaces({
    items: [
      {
        workspaceId: "ws-1",
        title: "metis",
        path: "/home/user/project/metis",
        sessionIds: ["s-1", "s-2"],
      },
    ],
  });
  const sessions = normalizeSessions(
    {
      items: [
        {
          sessionId: "s-1",
          cwd: "/home/user/project/metis",
          title: null,
          projections: { values: {} },
        },
        {
          sessionId: "s-2",
          cwd: "/home/user/project/metis",
          title: null,
          projections: { values: { title: "排查构建失败" } },
        },
      ],
    },
    host,
    ws,
  );
  assert.equal(sessions[0]?.title, "新会话");
  assert.equal(sessions[0]?.project, "metis");
  assert.equal(sessions[1]?.title, "排查构建失败");
});

test("normalizeChatHistory stamps startedAt from open turn/start, applySessionSnapshot seeds turn start, and completed assistant is never reused by a new turn chunk", () => {
  const openRecords = [
    { seq: 1, type: "turn/start", time: 1_700_000_001_000 },
    {
      seq: 2,
      type: "user/message",
      time: 1_700_000_001_000,
      data: { content: [{ type: "text", text: "analyze repo" }] },
    },
    {
      seq: 3,
      type: "assistant/message",
      time: 1_700_000_002_500,
      data: { message: { content: [{ type: "text", text: "working..." }] } },
    },
  ];
  const openHistory = normalizeChatHistory(
    { records: openRecords },
    undefined,
    { isRunning: true },
  );
  assert.equal(openHistory.length, 2);
  assert.equal(openHistory[1]?.startedAt, 1_700_000_001_000);
  assert.equal(openHistory[1]?.elapsedMs, undefined);

  const state = buildInitialLiveSnapshot();
  state.activeSessionId = "s-open";
  state.sessions = [
    {
      id: "s-open",
      title: "Open Turn",
      hostId: "local",
      hostName: "local",
      isRemote: false,
      project: "metis",
      cwd: "/repo/metis",
      branch: "main",
      status: "running",
      unread: false,
      pinned: false,
      archived: false,
      updatedLabel: "刚刚",
      telemetry: {
        hostName: "local",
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

  applyElectronStreamBatch(
    {
      seq: 1,
      flushedAt: 1_700_000_003_000,
      events: [
        {
          type: "session.snapshot",
          nodeId: "local",
          sessionId: "s-open",
          timestamp: 1_700_000_003_000,
          payload: { running: true, records: openRecords },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(
    state.messagesBySession["s-open"]?.[1]?.startedAt,
    1_700_000_001_000,
  );

  // Subsequent turn/end computes real elapsedMs from the seeded open turn/start
  applyElectronStreamBatch(
    {
      seq: 2,
      flushedAt: 1_700_000_006_000,
      events: [
        {
          type: "session.event",
          nodeId: "local",
          sessionId: "s-open",
          timestamp: 1_700_000_006_000,
          payload: { type: "turn/end", time: 1_700_000_006_000 },
        },
      ],
    },
    state,
    noopHooks,
  );
  const completedMsg = state.messagesBySession["s-open"]?.[1];
  assert.equal(completedMsg?.elapsedMs, 5000);
  assert.equal(completedMsg?.streaming, false);

  // A new streaming chunk after completion must create a fresh assistant message, never reusing the completed one
  applyElectronStreamBatch(
    {
      seq: 3,
      flushedAt: 1_700_000_009_000,
      events: [
        {
          type: "conversation.delta",
          nodeId: "local",
          sessionId: "s-open",
          timestamp: 1_700_000_009_000,
          payload: { type: "text-delta", delta: "Next turn reply" },
        },
      ],
    },
    state,
    noopHooks,
  );
  const msgsAfter = state.messagesBySession["s-open"] ?? [];
  assert.equal(msgsAfter.length, 3);
  assert.equal(msgsAfter[1]?.elapsedMs, 5000);
  assert.equal(msgsAfter[1]?.streaming, false);
  assert.equal(msgsAfter[2]?.content, "Next turn reply");
  assert.equal(msgsAfter[2]?.streaming, true);
});

test("DSH workspace/changes subagent rollup attaches to parent turnChanges, respects turn boundaries, preserves snapshot metadata, and bumps diffRevisionByCwd", () => {
  const state = buildInitialLiveSnapshot();
  state.activeSessionId = "s-parent";
  const baseTelemetry = {
    hostName: "local",
    branch: "main",
    mcpConnected: 0,
    backgroundJobs: 0,
    tokPerSec: 0,
    cacheHitPct: 0,
    contextPct: 0,
    contextTokens: "",
  };
  state.sessions = [
    {
      id: "s-parent",
      title: "Parent",
      hostId: "local",
      hostName: "local",
      isRemote: false,
      project: "metis",
      cwd: "/repo/metis",
      branch: "main",
      status: "idle",
      unread: false,
      pinned: false,
      archived: false,
      updatedLabel: "刚刚",
      telemetry: { ...baseTelemetry },
    },
    {
      id: "s-child-1",
      title: "Worker A",
      hostId: "local",
      hostName: "local",
      isRemote: false,
      project: "metis",
      cwd: "/repo/metis-wt-1",
      branch: "feat/a",
      status: "running",
      unread: false,
      pinned: false,
      archived: false,
      updatedLabel: "刚刚",
      origin: "subagent",
      parentSessionId: "s-parent",
      subagentLabel: "Worker A",
      telemetry: { ...baseTelemetry },
    },
    {
      id: "s-child-2",
      title: "Worker B",
      hostId: "local",
      hostName: "local",
      isRemote: false,
      project: "metis",
      cwd: "/repo/metis",
      branch: "main",
      status: "running",
      unread: false,
      pinned: false,
      archived: false,
      updatedLabel: "刚刚",
      origin: "subagent",
      parentSessionId: "s-parent",
      subagentLabel: "Worker B",
      telemetry: { ...baseTelemetry },
    },
  ];
  state.messagesBySession["s-parent"] = [
    { id: "u1", seq: 1, role: "user", content: "turn 1", timestamp: "10:00" },
    { id: "a1", seq: 2, role: "assistant", content: "working", timestamp: "10:00" },
  ];

  // 1. Parent emits its own workspace/changes for turn 1
  applyElectronStreamBatch(
    {
      seq: 1,
      flushedAt: 1000,
      events: [
        {
          type: "session.event",
          nodeId: "local",
          sessionId: "s-parent",
          timestamp: 1000,
          payload: { seq: 10, type: "workspace/changes", data: { turn: 1 } },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.deepEqual(state.sessions[0]?.turnChanges, [{ seq: 10, turn: 1 }]);
  const parentKey = diffRevisionKey("local", "/repo/metis");
  const child1Key = diffRevisionKey("local", "/repo/metis-wt-1");
  const revAfterParent = state.diffRevisionByCwd?.[parentKey] ?? 0;
  assert.ok(revAfterParent >= 1);

  // 2. Async subagent emits workspace/changes while parent is idle (before Turn 2 starts)
  applyElectronStreamBatch(
    {
      seq: 2,
      flushedAt: 2000,
      events: [
        {
          type: "session.event",
          nodeId: "local",
          sessionId: "s-child-1",
          timestamp: 2000,
          payload: { seq: 5, type: "workspace/changes", data: { turn: 1 } },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(state.sessions[0]?.turnChanges?.length, 1);
  assert.equal(state.sessions[0]?.turnChanges?.[0]?.seq, 10);
  assert.equal(state.sessions[0]?.turnChanges?.[0]?.revision, 1);
  assert.deepEqual(state.sessions[0]?.turnChanges?.[0]?.subagentTurns, [
    {
      sessionId: "s-child-1",
      seq: 5,
      label: "Worker A",
      cwd: "/repo/metis-wt-1",
    },
  ]);
  assert.ok((state.diffRevisionByCwd?.[child1Key] ?? 0) >= 1);
  assert.ok((state.diffRevisionByCwd?.[parentKey] ?? 0) > revAfterParent);

  // 3. Parent snapshot re-hydration preserves rolled-up subagentTurns and revision
  applyElectronStreamBatch(
    {
      seq: 3,
      flushedAt: 2500,
      events: [
        {
          type: "session.snapshot",
          nodeId: "local",
          sessionId: "s-parent",
          timestamp: 2500,
          payload: {
            running: false,
            records: [
              { seq: 10, type: "workspace/changes", data: { turn: 1 } },
            ],
          },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(state.sessions[0]?.turnChanges?.[0]?.subagentTurns?.length, 1);
  assert.equal(state.sessions[0]?.turnChanges?.[0]?.revision, 1);

  // 4. Parent starts Turn 2; new subagent change attaches to a new Turn 2 entry instead of mutating Turn 1
  applyElectronStreamBatch(
    {
      seq: 4,
      flushedAt: 3000,
      events: [
        {
          type: "session.event",
          nodeId: "local",
          sessionId: "s-parent",
          timestamp: 3000,
          payload: { type: "turn/start", time: 3000 },
        },
        {
          type: "session.event",
          nodeId: "local",
          sessionId: "s-child-2",
          timestamp: 3500,
          payload: { seq: 7, type: "workspace/changes", data: { turn: 1 } },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(state.sessions[0]?.turnChanges?.length, 2);
  assert.equal(state.sessions[0]?.turnChanges?.[0]?.subagentTurns?.length, 1);
  assert.equal(state.sessions[0]?.turnChanges?.[1]?.turn, 2);
  assert.equal(state.sessions[0]?.turnChanges?.[1]?.seq, -2);
  assert.equal(state.sessions[0]?.turnChanges?.[1]?.revision, 1);
  assert.deepEqual(state.sessions[0]?.turnChanges?.[1]?.subagentTurns, [
    {
      sessionId: "s-child-2",
      seq: 7,
      label: "Worker B",
      cwd: "/repo/metis",
    },
  ]);

  // 5. Parent later emits its own Turn 2 workspace/changes -> upgrades synthetic entry in place & preserves subagentTurns
  applyElectronStreamBatch(
    {
      seq: 5,
      flushedAt: 4000,
      events: [
        {
          type: "session.event",
          nodeId: "local",
          sessionId: "s-parent",
          timestamp: 4000,
          payload: { seq: 25, type: "workspace/changes", data: { turn: 2 } },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(state.sessions[0]?.turnChanges?.length, 2);
  assert.equal(state.sessions[0]?.turnChanges?.[1]?.seq, 25);
  assert.equal(state.sessions[0]?.turnChanges?.[1]?.revision, 2);
  assert.equal(state.sessions[0]?.turnChanges?.[1]?.subagentTurns?.length, 1);

  // 6. Child snapshot re-hydration is idempotent (no duplicate subagent ref)
  applyElectronStreamBatch(
    {
      seq: 6,
      flushedAt: 4500,
      events: [
        {
          type: "session.snapshot",
          nodeId: "local",
          sessionId: "s-child-2",
          timestamp: 4500,
          payload: {
            running: false,
            records: [
              { seq: 7, type: "workspace/changes", data: { turn: 1 } },
            ],
          },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(state.sessions[0]?.turnChanges?.[1]?.subagentTurns?.length, 1);
});

test("normalizeWorkspaceDiff preserves fingerprint, fingerprintOnly, and subagent attribution fields", () => {
  const fp = normalizeWorkspaceDiff({
    scope: "working-tree",
    isGitRepo: true,
    fingerprint: "sha256:abc123",
    fingerprintOnly: true,
    files: [],
  });
  assert.equal(fp.fingerprint, "sha256:abc123");
  assert.equal(fp.fingerprintOnly, true);
  assert.deepEqual(fp.files, []);

  const mergedTurn = normalizeWorkspaceDiff({
    scope: "turn",
    turnSeq: 12,
    turn: 1,
    files: [
      {
        path: "src/worker.ts",
        status: "modified",
        added: 4,
        removed: 1,
        fileIndex: 1,
        hunksLoaded: false,
        entryKey: "s-child-1:5:0:src/worker.ts",
        sourceSessionId: "s-child-1",
        sourceLabel: "Worker A",
        sourceCwd: "/repo/wt-1",
        sourceTurnSeq: 5,
        sourceFileIndex: 0,
        isolatedCwd: true,
      },
    ],
  });
  const file = mergedTurn.files[0];
  assert.equal(file?.entryKey, "s-child-1:5:0:src/worker.ts");
  assert.equal(file?.sourceSessionId, "s-child-1");
  assert.equal(file?.sourceLabel, "Worker A");
  assert.equal(file?.sourceCwd, "/repo/wt-1");
  assert.equal(file?.sourceTurnSeq, 5);
  assert.equal(file?.sourceFileIndex, 0);
  assert.equal(file?.isolatedCwd, true);
});

test("electron-stream marks non-active sessions unread on live completion and bumps diffRevisionByCwd only on file-modifying tools", () => {
  const state = buildInitialLiveSnapshot();
  state.activeSessionId = "s-active";
  const makeSess = (id: string, status: "running" | "idle") => ({
    id,
    title: id,
    hostId: "local",
    hostName: "local",
    isRemote: false,
    project: "metis",
    cwd: "/repo/metis",
    branch: "main",
    status,
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    updatedAtMs: 1000,
    telemetry: {
      hostName: "local",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: status === "running" ? 1 : 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: "",
    },
  });
  state.sessions = [
    makeSess("s-active", "running"),
    makeSess("s-bg", "running"),
    makeSess("s-bg-snap", "idle"),
  ];
  const revKey = diffRevisionKey("local", "/repo/metis");

  // Read-only tool_result does not bump diffRevisionByCwd
  applyElectronStreamBatch(
    {
      seq: 1,
      flushedAt: 2000,
      events: [
        {
          type: "session.event",
          nodeId: "local",
          sessionId: "s-active",
          timestamp: 2000,
          payload: {
            type: "tool/result",
            data: { toolName: "read_file", toolCallId: "t-1", content: "ok" },
          },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(state.diffRevisionByCwd?.[revKey] ?? 0, 0);

  // File-modifying tool_result bumps diffRevisionByCwd
  applyElectronStreamBatch(
    {
      seq: 2,
      flushedAt: 2100,
      events: [
        {
          type: "session.event",
          nodeId: "local",
          sessionId: "s-active",
          timestamp: 2100,
          payload: {
            type: "tool/result",
            data: { toolName: "edit_file", toolCallId: "t-2", content: "ok" },
          },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(state.diffRevisionByCwd?.[revKey], 1);

  // Active session turn/end does NOT mark unread, does bump diffRevision
  applyElectronStreamBatch(
    {
      seq: 3,
      flushedAt: 3000,
      events: [
        {
          type: "session.event",
          nodeId: "local",
          sessionId: "s-active",
          timestamp: 3000,
          payload: { type: "turn/end", time: 3000 },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(state.sessions[0]?.unread, false);
  assert.equal(state.diffRevisionByCwd?.[revKey], 2);

  // Background session turn/end DOES mark unread and updates updatedAtMs
  applyElectronStreamBatch(
    {
      seq: 4,
      flushedAt: 4000,
      events: [
        {
          type: "session.event",
          nodeId: "local",
          sessionId: "s-bg",
          timestamp: 4000,
          payload: { type: "turn/end", time: 4000 },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(state.sessions[1]?.unread, true);
  assert.equal(state.sessions[1]?.updatedAtMs, 4000);
  assert.equal(state.diffRevisionByCwd?.[revKey], 3);

  // Initial snapshot hydration for background idle session must NOT mark unread
  applyElectronStreamBatch(
    {
      seq: 5,
      flushedAt: 5000,
      events: [
        {
          type: "session.snapshot",
          nodeId: "local",
          sessionId: "s-bg-snap",
          timestamp: 5000,
          payload: { running: false, records: [] },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(state.sessions[2]?.unread, false);
});

test("normalizeQuestionPayload & applyElectronStreamBatch handle DSH nested questions[], multiSelect, string options, and userQuestions projection recovery", () => {
  // 1. Nested DSH question.requested (multi-question + multiSelect + description -> detail)
  const realDshPayload = {
    id: "call-dsh-1",
    questionId: "call-dsh-1",
    callId: "call-dsh-1",
    sessionId: "s-dsh",
    questions: [
      {
        id: "db",
        header: "Database",
        question: "Which primary database?",
        detail: "Choose your storage engine",
        options: [
          { label: "PostgreSQL", description: "ACID relational DB" },
          { label: "SQLite", description: "Embedded local file" },
        ],
        multiSelect: false,
      },
      {
        id: "addons",
        header: "Addons",
        question: "Which optional modules?",
        options: ["Auth", "Metrics"],
        multiSelect: true,
      },
    ],
    wait: { callId: "call-dsh-1" },
  };
  const normalized = normalizeQuestionPayload("s-dsh", realDshPayload);
  assert.ok(normalized);
  assert.equal(normalized.id, "call-dsh-1");
  assert.equal(normalized.prompt, "Which primary database?");
  assert.equal(normalized.header, "Database");
  assert.equal(normalized.detail, "Choose your storage engine");
  assert.equal(normalized.multiSelect, undefined);
  assert.deepEqual(normalized.options, [
    { key: "1", label: "PostgreSQL", detail: "ACID relational DB" },
    { key: "2", label: "SQLite", detail: "Embedded local file" },
  ]);
  assert.equal(normalized.questions?.length, 2);
  assert.equal(normalized.questions?.[1]?.id, "addons");
  assert.equal(normalized.questions?.[1]?.multiSelect, true);
  assert.deepEqual(normalized.questions?.[1]?.options, [
    { key: "1", label: "Auth", detail: "" },
    { key: "2", label: "Metrics", detail: "" },
  ]);

  // 2. Live waterfall question.requested -> applyElectronStreamBatch populates pendingQuestionsBySession
  const state = buildInitialLiveSnapshot();
  state.sessions = [
    {
      id: "s-dsh",
      title: "DSH Task",
      hostId: "local",
      hostName: "local",
      isRemote: false,
      project: "metis",
      cwd: "/repo/metis",
      branch: "main",
      status: "running",
      unread: false,
      pinned: false,
      archived: false,
      updatedLabel: "刚刚",
      telemetry: {
        hostName: "local",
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
  applyElectronStreamBatch(
    {
      seq: 1,
      flushedAt: 1000,
      events: [
        {
          type: "question.requested",
          nodeId: "local",
          sessionId: "s-dsh",
          timestamp: 1000,
          payload: realDshPayload,
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(state.pendingQuestionsBySession["s-dsh"]?.id, "call-dsh-1");
  assert.equal(state.pendingQuestionsBySession["s-dsh"]?.options.length, 2);
  assert.equal(state.pendingQuestionsBySession["s-dsh"]?.questions?.length, 2);
  assert.equal(state.sessions[0]?.status, "question");

  // 3. Reconnect recovery via session.snapshot projections.values.userQuestions.active
  delete state.pendingQuestionsBySession["s-dsh"];
  state.sessions[0]!.status = "running";
  applyElectronStreamBatch(
    {
      seq: 2,
      flushedAt: 2000,
      events: [
        {
          type: "session.snapshot",
          nodeId: "local",
          sessionId: "s-dsh",
          timestamp: 2000,
          payload: {
            running: true,
            records: [],
            projections: {
              values: {
                userQuestions: {
                  active: [
                    {
                      callId: "call-rec-7",
                      state: "open",
                      questions: [
                        {
                          id: "q-rec",
                          question: "Proceed with migration?",
                          options: [
                            { label: "Apply now", description: "Run DB migration" },
                            { label: "Skip", description: "Keep schema" },
                          ],
                        },
                      ],
                    },
                  ],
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
  assert.equal(state.pendingQuestionsBySession["s-dsh"]?.id, "call-rec-7");
  assert.deepEqual(state.pendingQuestionsBySession["s-dsh"]?.options, [
    { key: "1", label: "Apply now", detail: "Run DB migration" },
    { key: "2", label: "Skip", detail: "Keep schema" },
  ]);
  assert.equal(state.sessions[0]?.status, "question");

  // 4. Settling via session.projections (active: []) clears pendingQuestionsBySession
  const extractedEmpty = extractActiveQuestionFromProjections("s-dsh", {
    changes: [{ key: "userQuestions", val: { active: [] } }],
  });
  assert.equal(extractedEmpty.present, true);
  assert.equal(extractedEmpty.question, null);

  applyElectronStreamBatch(
    {
      seq: 3,
      flushedAt: 3000,
      events: [
        {
          type: "session.projections",
          nodeId: "local",
          sessionId: "s-dsh",
          timestamp: 3000,
          payload: {
            changes: [{ key: "userQuestions", val: { active: [] } }],
          },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(state.pendingQuestionsBySession["s-dsh"], undefined);
  assert.equal(state.sessions[0]?.status, "running");

  // 5. normalizeSessions detects active userQuestions projection and marks session status as question
  const sessions = normalizeSessions(
    {
      sessions: [
        {
          sessionId: "s-proj-q",
          cwd: "/repo/metis",
          running: true,
          projections: {
            values: {
              userQuestions: {
                active: [
                  {
                    callId: "call-list-1",
                    state: "open",
                    questions: [
                      { id: "q1", question: "Pick target?", options: ["A", "B"] },
                    ],
                  },
                ],
              },
            },
          },
        },
      ],
    },
    {
      id: "local",
      name: "local",
      isLocal: true,
      status: "online",
      lifecycle: "active",
      endpoint: "local",
      projects: ["metis"],
      pendingCount: 0,
      runningCount: 0,
    },
    normalizeWorkspaces([]),
  );
  assert.equal(sessions[0]?.status, "question");
  assert.equal(sessions[0]?.hostState, "question");
});

test("Stream C: DSH normalizers absorb work_snapshot/work_delta, unwrap paired <USER_MESSAGE> without harming literal tags, and render transition/review_feedback/nudge as concise Chinese notices", async () => {
  const { normalizeChatHistory, normalizeWireEventMessage } = await import(
    "../renderer/bridge/dsh-event-normalizers.ts"
  );

  // 1. work_snapshot + <USER_MESSAGE> -> silently absorbed, pure user text, zero XML
  const snapshotTurn = normalizeChatHistory([
    {
      seq: 1,
      type: "user/message",
      data: {
        message: {
          id: "u-snap",
          role: "user",
          content: [
            {
              type: "text",
              text: '<system-reminder>\n<METIS_EXECUTION_CONTEXT kind="work_snapshot" work_id="wrk_1" stage="active" revision="3" role="orchestrator">\n<!-- 系统注入 -->\n[WORK_HEADER]\nwork_id=wrk_1\n</METIS_EXECUTION_CONTEXT>\n</system-reminder>',
            },
            {
              type: "text",
              text: "<USER_MESSAGE>\n请帮我实现方案 A\n</USER_MESSAGE>",
            },
          ],
        },
      },
    },
  ]);
  assert.equal(snapshotTurn.length, 1);
  assert.equal(snapshotTurn[0]?.role, "user");
  assert.equal(snapshotTurn[0]?.content, "请帮我实现方案 A");
  assert.equal(snapshotTurn[0]?.content.includes("METIS_EXECUTION_CONTEXT"), false);
  assert.equal(snapshotTurn[0]?.content.includes("<USER_MESSAGE>"), false);

  // 2. work_delta + <USER_MESSAGE> -> silently absorbed
  const deltaMsg = normalizeWireEventMessage(
    {
      seq: 2,
      type: "user/message",
      data: {
        message: {
          id: "u-delta",
          role: "user",
          content:
            '<system-reminder>\n<METIS_EXECUTION_CONTEXT kind="work_delta" work_id="wrk_1" stage="active" revision="4">\nlivingSpec updated\n</METIS_EXECUTION_CONTEXT>\n</system-reminder>\n\n<USER_MESSAGE>\n继续推进\n</USER_MESSAGE>',
        },
      },
    },
    2,
  );
  assert.equal(deltaMsg?.role, "user");
  assert.equal(deltaMsg?.content, "继续推进");

  // 3. work_transition + <USER_MESSAGE> -> clean Chinese transition notice + clean user message
  const transitionMsgs = normalizeChatHistory([
    {
      seq: 3,
      type: "user/message",
      data: {
        message: {
          id: "u-trans",
          role: "user",
          content:
            '<system-reminder>\n<METIS_EXECUTION_CONTEXT kind="work_transition" work_id="wrk_1" from="shaping" to="active" stage="active" revision="5">\n<!-- comment -->\nStage transitioned: shaping -> active\n</METIS_EXECUTION_CONTEXT>\n</system-reminder>\n\n<USER_MESSAGE>\n按定稿开始实现\n</USER_MESSAGE>',
        },
      },
    },
  ]);
  assert.equal(transitionMsgs.length, 2);
  assert.equal(transitionMsgs[0]?.role, "assistant");
  assert.equal(transitionMsgs[0]?.systemContext?.label, "阶段转移 · 立项 → 执行");
  assert.equal(
    transitionMsgs[0]?.systemContext?.detail.includes("METIS_EXECUTION_CONTEXT"),
    false,
  );
  assert.equal(transitionMsgs[1]?.role, "user");
  assert.equal(transitionMsgs[1]?.content, "按定稿开始实现");

  // 4. System-only review_feedback & missing_outputs_nudge -> concise Chinese systemContext, zero fake user bubble
  const reviewFeedbackMsg = normalizeWireEventMessage(
    {
      seq: 4,
      type: "user/message",
      data: {
        message: {
          id: "u-rework",
          role: "user",
          content:
            '<system-reminder>\n<METIS_EXECUTION_CONTEXT kind="review_feedback" work_id="wrk_1" stage="active" round="1/3">\nCritical: missing null check in auth.ts\n</METIS_EXECUTION_CONTEXT>\n</system-reminder>',
        },
      },
    },
    4,
  );
  assert.equal(reviewFeedbackMsg?.role, "assistant");
  assert.equal(reviewFeedbackMsg?.systemContext?.label, "审查返工 (1/3)");
  assert.ok(
    reviewFeedbackMsg?.systemContext?.detail.includes("missing null check"),
  );
  assert.equal(
    reviewFeedbackMsg?.systemContext?.detail.includes("METIS_EXECUTION_CONTEXT"),
    false,
  );

  const nudgeMsg = normalizeWireEventMessage(
    {
      seq: 5,
      type: "user/message",
      data: {
        message: {
          id: "u-nudge",
          role: "user",
          content:
            '<system-reminder>\n<METIS_EXECUTION_CONTEXT kind="missing_outputs_nudge" work_id="wrk_1" stage="active">\n请补齐 docs/report.md\n</METIS_EXECUTION_CONTEXT>\n</system-reminder>',
        },
      },
    },
    5,
  );
  assert.equal(nudgeMsg?.role, "assistant");
  assert.equal(nudgeMsg?.systemContext?.label, "产出补齐");

  // 5. Literal <USER_MESSAGE> typed by user without paired <METIS_EXECUTION_CONTEXT> must NOT be unwrapped
  const literalUserMsg = normalizeWireEventMessage(
    {
      seq: 6,
      type: "user/message",
      data: {
        message: {
          id: "u-literal",
          role: "user",
          content: "<USER_MESSAGE>\n字面量测试\n</USER_MESSAGE>",
        },
      },
    },
    6,
  );
  assert.equal(literalUserMsg?.role, "user");
  assert.equal(literalUserMsg?.content, "<USER_MESSAGE>\n字面量测试\n</USER_MESSAGE>");

  // 6. R4-F01: Turn-1 /<skill> with skills_catalog + skill_invocation (both separate and legacy concatenated)
  const separateSkillMsgs = normalizeChatHistory([
    {
      seq: 7,
      type: "user/message",
      data: {
        message: {
          id: "u-skill-sep",
          role: "user",
          content: [
            {
              type: "text",
              text: '<system-reminder>\n<METIS_EXECUTION_CONTEXT kind="skills_catalog">\n<available_skills><skill><name>review</name></skill></available_skills>\n</METIS_EXECUTION_CONTEXT>\n</system-reminder>',
            },
            {
              type: "text",
              text: '<system-reminder>\n<METIS_EXECUTION_CONTEXT kind="skill_invocation" skill="review">\n<SKILL_INVOCATION name="review">Inspect</SKILL_INVOCATION>\n</METIS_EXECUTION_CONTEXT>\n</system-reminder>',
            },
            { type: "text", text: "<USER_MESSAGE>\n/review check diff\n</USER_MESSAGE>" },
          ],
        },
      },
    },
  ]);
  assert.equal(separateSkillMsgs.length, 2);
  assert.equal(separateSkillMsgs[0]?.role, "assistant");
  assert.equal(separateSkillMsgs[0]?.systemContext?.label, "技能");
  assert.equal(separateSkillMsgs[0]?.systemContext?.detail, "✦ 已激活技能 /review");
  assert.equal(separateSkillMsgs[1]?.role, "user");
  assert.equal(separateSkillMsgs[1]?.content, "/review check diff");

  const legacyConcatSkillMsgs = normalizeChatHistory([
    {
      seq: 8,
      type: "user/message",
      data: {
        message: {
          id: "u-skill-legacy",
          role: "user",
          content:
            '<system-reminder>\n<METIS_EXECUTION_CONTEXT kind="skills_catalog">\n<available_skills/>\n</METIS_EXECUTION_CONTEXT>\n\n<METIS_EXECUTION_CONTEXT kind="skill_invocation" skill="review">\n<SKILL_INVOCATION name="review">Inspect</SKILL_INVOCATION>\n</METIS_EXECUTION_CONTEXT>\n</system-reminder>\n\n<USER_MESSAGE>\n/review check diff\n</USER_MESSAGE>',
        },
      },
    },
  ]);
  assert.equal(legacyConcatSkillMsgs.length, 2);
  assert.equal(legacyConcatSkillMsgs[0]?.role, "assistant");
  assert.equal(legacyConcatSkillMsgs[0]?.systemContext?.label, "技能");
  assert.equal(legacyConcatSkillMsgs[0]?.systemContext?.detail, "✦ 已激活技能 /review");
  assert.equal(legacyConcatSkillMsgs[1]?.role, "user");
  assert.equal(legacyConcatSkillMsgs[1]?.content, "/review check diff");
});

test("Stream C: tool-display-utils supports flat V2 Work args and legacy data/payload envelopes, and mock-work mirrors dispatchWork + includeContextPreview", async () => {
  const {
    extractWorkToolDisplayArgs,
    resolveWorkToolActionVerb,
    resolveWorkToolDisplaySubtitle,
  } = await import("../renderer/bridge/tool-display-utils.ts");
  const { createMockBridge } = await import("../renderer/bridge/mock-bridge.ts");

  // Flat V2 top-level Work args
  const flatReview = {
    op: "report_artifact",
    artifactKind: "review",
    verdict: "approved",
    title: "独立验收通过",
    path: ".metis/review.md",
    summary: "全部验收标准已核查",
    workId: "wrk_1",
  };
  assert.equal(resolveWorkToolActionVerb("work_signal", flatReview), "提交审查结论");
  assert.equal(resolveWorkToolDisplaySubtitle("work_signal", flatReview), "独立验收通过");
  assert.equal(extractWorkToolDisplayArgs(flatReview).verdict, "approved");

  assert.equal(
    resolveWorkToolActionVerb("work_signal", { op: "stage_ready", targetStage: "review", summary: "自测通过" }),
    "宣告阶段就绪",
  );
  assert.equal(
    resolveWorkToolActionVerb("work_signal", { op: "update_spec", summary: "更新方案" }),
    "更新立项方案",
  );
  assert.equal(
    resolveWorkToolActionVerb("work_signal", { op: "report_blocker", nonBlocking: true, summary: "顺手记一项" }),
    "登记跟进发现",
  );

  // Legacy data.*/payload.* fallback still works
  const legacyRecall = extractWorkToolDisplayArgs({
    op: "search",
    payload: { q: "legacy query", id: "wrk_legacy" },
  });
  assert.equal(legacyRecall.query, "legacy query");
  assert.equal(legacyRecall.workId, "wrk_legacy");
  assert.equal(resolveWorkToolDisplaySubtitle("work_recall", { op: "search", data: { q: "diff baseline" } }), "diff baseline");

  // Mock work mirrors new dispatchWork & includeContextPreview
  const bridge = createMockBridge("normal");
  const snap = await bridge.getSnapshot();
  const hostId = snap.hosts[0]!.id;

  const planDispatch = await bridge.dispatchWork!(hostId, {
    title: "规划新模块",
    cwd: "/repo/metis",
    roleId: "planner",
    planFirst: true,
    isolation: "in_place",
  });
  assert.equal(planDispatch.ok, true);
  assert.equal(planDispatch.data?.work.status, "shaping");

  const researchDispatch = await bridge.dispatchWork!(hostId, {
    title: "只读排查鉴权",
    cwd: "/repo/metis",
    roleId: "explorer",
    planFirst: false,
    isolation: "in_place",
  });
  assert.equal(researchDispatch.ok, true);
  assert.equal(researchDispatch.data?.work.status, "active");
  assert.equal(researchDispatch.data?.work.traits.researchOnly, true);

  const normalizedOrchPlanFirst = await bridge.dispatchWork!(hostId, {
    title: "旧载荷归一测试",
    cwd: "/repo/metis",
    roleId: "orchestrator",
    planFirst: true,
  });
  assert.equal(normalizedOrchPlanFirst.ok, true);
  assert.equal(normalizedOrchPlanFirst.data?.work.status, "shaping");

  const conflictDispatch = await bridge.dispatchWork!(hostId, {
    title: "语义冲突",
    cwd: "/repo/metis",
    roleId: "explorer",
    planFirst: true,
  });
  assert.equal(conflictDispatch.ok, false);
  assert.equal(conflictDispatch.code, "ERR_INVALID_INPUT");

  const detailRes = await bridge.getWorkDetail!(
    hostId,
    planDispatch.data!.work.id,
    { includeContextPreview: true, previewRoleId: "planner" },
  );
  assert.equal(detailRes.ok, true);
  assert.equal(detailRes.detail?.contextPreview?.roleId, "planner");
  assert.ok(detailRes.detail?.contextPreview?.text.includes("[WORK_HEADER]"));

  // Multi-text-block DSH user/message with execution context unwraps first <USER_MESSAGE> cleanly with zero XML leak
  const multiBlockMsgs = normalizeChatHistory({
    events: [
      {
        seq: 7,
        type: "user/message",
        data: {
          message: {
            id: "u-dsh-multi",
            role: "user",
            content: [
              {
                type: "text",
                text: '<system-reminder>\n<METIS_EXECUTION_CONTEXT kind="work_snapshot" work_id="wrk_m" stage="active" revision="1">\n[WORK_HEADER]\nwork_id: wrk_m\n</METIS_EXECUTION_CONTEXT>\n</system-reminder>',
              },
              { type: "text", text: "<USER_MESSAGE>\n第一行\n</USER_MESSAGE>" },
              { type: "text", text: "第二行" },
            ],
          },
        },
      },
    ],
  });
  const multiUserMsg = multiBlockMsgs.find((m) => m.role === "user");
  assert.ok(multiUserMsg);
  assert.equal(multiUserMsg.content, "第一行\n第二行");
  assert.equal(multiUserMsg.content.includes("<USER_MESSAGE>"), false);

  // Text + image DSH user/message with execution context unwraps <USER_MESSAGE> in both content and contentParts
  const imgBlockMsgs = normalizeChatHistory({
    events: [
      {
        seq: 8,
        type: "user/message",
        data: {
          message: {
            id: "u-dsh-img",
            role: "user",
            content: [
              {
                type: "text",
                text: '<system-reminder>\n<METIS_EXECUTION_CONTEXT kind="work_snapshot" work_id="wrk_m" stage="active" revision="1">\n[WORK_HEADER]\nwork_id: wrk_m\n</METIS_EXECUTION_CONTEXT>\n</system-reminder>',
              },
              { type: "text", text: "<USER_MESSAGE>\n请看截图\n</USER_MESSAGE>" },
              { type: "image", attachment: { attachmentId: "att-1", name: "shot.png", mediaType: "image/png", bytes: 42 } },
            ],
          },
        },
      },
    ],
  });
  const imgUserMsg = imgBlockMsgs.find((m) => m.role === "user");
  assert.ok(imgUserMsg);
  assert.equal(imgUserMsg.content, "请看截图");
  assert.equal(imgUserMsg.content.includes("<USER_MESSAGE>"), false);
  assert.equal(imgUserMsg.contentParts?.[0]?.type, "text");
  assert.equal(
    imgUserMsg.contentParts?.[0]?.type === "text" ? imgUserMsg.contentParts[0].text : "",
    "请看截图",
  );
});
