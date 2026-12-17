import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type {
  DesktopSnapshot,
  MessageItem,
  SessionItem,
} from "../renderer/bridge/types.ts";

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

const {
  applyToolResultToMessages,
  mergeAssistantMessageIntoList,
  normalizeChatHistory,
  normalizeWireEventMessage,
} = await import("../renderer/bridge/dsh-event-normalizers.ts");
const { applyElectronStreamBatch, mergeSnapshotMessages } =
  await import("../renderer/bridge/electron-stream.ts");
const { formatTokenCount } =
  await import("../renderer/bridge/dsh-telemetry.ts");

const noopHooks = {
  onCoordinator: () => {},
  onHydrateNode: () => {},
  onRefreshModelsAndSettings: () => {},
};

function makeSession(overrides: Partial<SessionItem> = {}): SessionItem {
  return {
    id: "s1",
    title: "Demo",
    hostId: "h1",
    hostName: "本机",
    isRemote: false,
    project: "metis",
    cwd: "/tmp/metis",
    branch: "main",
    status: "idle",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    model: "deepseek-reasoner",
    telemetry: {
      hostName: "本机",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 42.5,
      cacheHitPct: 88,
      cacheReadTokens: 10000,
      contextPct: 24,
      contextTokens: "30k",
      contextUsedTokens: 30000,
      contextWindow: 128000,
    },
    ...overrides,
  };
}

test("normalizeWireEventMessage attaches usage.reasoningTokens and mergeAssistantMessageIntoList accumulates them", () => {
  const m1 = normalizeWireEventMessage(
    {
      seq: 1,
      type: "assistant/message",
      data: {
        usage: { reasoningTokens: 420 },
        message: {
          role: "assistant",
          content: [{ type: "reasoning", text: "第一步思考" }],
        },
      },
    },
    1,
  );
  const m2 = normalizeWireEventMessage(
    {
      seq: 2,
      type: "assistant/message",
      data: {
        usage: { reasoningTokens: 780 },
        message: {
          role: "assistant",
          content: [
            { type: "reasoning", text: "第二步思考" },
            { type: "text", text: "最终答案" },
          ],
        },
      },
    },
    2,
  );
  assert.ok(m1 && m2);
  assert.equal(m1.blocks?.[0]?.kind, "reasoning");
  if (m1.blocks?.[0]?.kind === "reasoning")
    assert.equal(m1.blocks[0].reasoningTokens, 420);

  const list: MessageItem[] = [];
  mergeAssistantMessageIntoList(list, m1);
  mergeAssistantMessageIntoList(list, m2);
  assert.equal(list.length, 1);
  const firstBlock = list[0]?.blocks?.[0];
  assert.equal(firstBlock?.kind, "reasoning");
  if (firstBlock?.kind === "reasoning") {
    assert.equal(firstBlock.reasoningTokens, 1200);
    assert.equal(formatTokenCount(firstBlock.reasoningTokens), "1.2k");
  }
});

test("normalizeChatHistory preserves reasoningTokens across multi-step assistant turns", () => {
  const history = normalizeChatHistory({
    events: [
      {
        seq: 1,
        type: "user/message",
        data: { content: [{ type: "text", text: "排查问题" }] },
      },
      {
        seq: 2,
        type: "assistant/message",
        data: {
          usage: { reasoningTokens: 350 },
          message: {
            role: "assistant",
            content: [
              { type: "reasoning", text: "查看日志" },
              {
                type: "tool-call",
                id: "tc1",
                name: "bash",
                input: { command: "ls" },
              },
            ],
          },
        },
      },
      {
        seq: 3,
        type: "tool/result",
        data: { toolCallId: "tc1", content: "ok", durationMs: 120 },
      },
      {
        seq: 4,
        type: "assistant/message",
        data: {
          usage: { reasoningTokens: 510 },
          message: {
            role: "assistant",
            content: [
              { type: "reasoning", text: "总结原因" },
              { type: "text", text: "已定位问题" },
            ],
          },
        },
      },
    ],
  });
  assert.equal(history.length, 2);
  const blocks = history[1]?.blocks ?? [];
  assert.equal(blocks.length, 4);
  assert.equal(blocks[0]?.kind, "reasoning");
  if (blocks[0]?.kind === "reasoning")
    assert.equal(blocks[0].reasoningTokens, 350);
  assert.equal(blocks[2]?.kind, "reasoning");
  if (blocks[2]?.kind === "reasoning")
    assert.equal(blocks[2].reasoningTokens, 510);
});

test("applyElectronStreamBatch stamps and accumulates usage.reasoningTokens onto active streaming reasoning block", () => {
  const state = {
    sessions: [makeSession()],
    messagesBySession: {},
    hosts: [],
    mcpServersByNode: {},
    terminals: [],
  } as unknown as DesktopSnapshot;

  const changed = applyElectronStreamBatch(
    {
      seq: 1,
      events: [
        {
          type: "conversation.delta",
          sessionId: "s1",
          payload: { type: "reasoning-delta", text: "分析中" },
        },
        {
          type: "conversation.delta",
          sessionId: "s1",
          payload: { usage: { reasoningTokens: 640 } },
        },
        {
          type: "conversation.delta",
          sessionId: "s1",
          payload: { usage: { reasoningTokens: 160 } },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(changed, true);
  const blk = state.messagesBySession["s1"]?.[0]?.blocks?.[0];
  assert.equal(blk?.kind, "reasoning");
  if (blk?.kind === "reasoning") assert.equal(blk.reasoningTokens, 800);
});

test("normalizeChatHistory keeps mid-turn systemContext inside unified assistant turn and attaches turn elapsedMs", () => {
  const history = normalizeChatHistory({
    events: [
      {
        seq: 1,
        time: 1000,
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
      {
        seq: 2,
        time: 1100,
        type: "user/message",
        data: {
          source: { kind: "user" },
          content: [{ type: "text", text: "检查构建" }],
        },
      },
      { seq: 3, time: 1200, type: "turn/start" },
      {
        seq: 4,
        time: 1500,
        type: "assistant/message",
        data: {
          message: {
            role: "assistant",
            content: [
              { type: "reasoning", text: "先运行测试" },
              {
                type: "tool-call",
                id: "tc-1",
                name: "bash",
                input: { command: "pnpm test" },
              },
            ],
          },
        },
      },
      {
        seq: 5,
        time: 2000,
        type: "tool/result",
        data: { toolCallId: "tc-1", content: "ok", durationMs: 320 },
      },
      {
        seq: 6,
        time: 2100,
        type: "user/message",
        data: {
          source: {
            kind: "runtime-context",
            form: "notice",
            summary: "工作区状态更新",
          },
          content: [
            {
              type: "text",
              text: "<system-reminder>\ngit status changed\n</system-reminder>",
            },
          ],
        },
      },
      {
        seq: 7,
        time: 3200,
        type: "assistant/message",
        data: {
          message: {
            role: "assistant",
            content: [
              { type: "reasoning", text: "汇总结果" },
              { type: "text", text: "构建与测试全部通过" },
            ],
          },
        },
      },
      {
        seq: 8,
        time: 4700,
        type: "turn/end",
        data: { reason: { kind: "completed" } },
      },
    ],
  });

  // Standalone session-start context + user prompt + ONE unified assistant turn
  assert.equal(history.length, 3);
  assert.equal(history[0]?.systemContext?.label, "工作区指令 · AGENTS.md");
  assert.equal(history[1]?.role, "user");
  const turn = history[2];
  assert.ok(turn);
  assert.equal(turn.role, "assistant");
  assert.equal(turn.systemContext, undefined);
  assert.equal(turn.content, "构建与测试全部通过");
  assert.equal(turn.elapsedMs, 3500);
  assert.deepEqual(
    turn.blocks?.map((b) => b.kind),
    ["reasoning", "tools", "system_context", "reasoning", "text"],
  );
  const ctxBlk = turn.blocks?.[2];
  assert.equal(ctxBlk?.kind, "system_context");
  if (ctxBlk?.kind === "system_context") {
    assert.equal(ctxBlk.note.label, "系统提示 · 工作区状态更新");
    assert.equal(ctxBlk.note.detail, "git status changed");
  }
});

test("live multi-step streaming merges mid-turn systemContext into active assistant turn, preserves renderKey across snapshots, and deduplicates re-delivered wire events", () => {
  const state = {
    sessions: [makeSession()],
    messagesBySession: {},
    hosts: [],
    mcpServersByNode: {},
    terminals: [],
  } as unknown as DesktopSnapshot;

  const emit = (
    seq: number,
    events: Parameters<typeof applyElectronStreamBatch>[0]["events"],
  ) =>
    applyElectronStreamBatch(
      { seq, flushedAt: 10_000 + seq * 100, events },
      state,
      noopHooks,
    );

  // User prompt + turn start + step 1 streaming
  emit(1, [
    {
      type: "session.event",
      sessionId: "s1",
      timestamp: 10_000,
      payload: {
        type: "event",
        event: {
          seq: 1,
          time: 10_000,
          type: "user/message",
          data: {
            source: { kind: "user" },
            content: [{ type: "text", text: "修复问题" }],
          },
        },
      },
    },
    {
      type: "session.event",
      sessionId: "s1",
      timestamp: 10_100,
      payload: {
        type: "event",
        event: { seq: 2, time: 10_100, type: "turn/start" },
      },
    },
    {
      type: "conversation.delta",
      sessionId: "s1",
      timestamp: 10_200,
      payload: { deltaKind: "reasoning", reasoningDelta: "第一步思考" },
    },
    {
      type: "conversation.delta",
      sessionId: "s1",
      timestamp: 10_300,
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

  const initialTurn = state.messagesBySession["s1"]?.[1];
  assert.ok(initialTurn);
  const stableRenderKey = initialTurn.renderKey;
  assert.ok(stableRenderKey?.startsWith("stream-"));

  // Mid-turn snapshot BEFORE step 1 wire commit must still preserve stream renderKey
  emit(2, [
    {
      type: "session.snapshot",
      sessionId: "s1",
      timestamp: 10_600,
      payload: {
        running: true,
        records: [
          {
            type: "event",
            event: {
              seq: 1,
              time: 10_000,
              type: "user/message",
              data: {
                source: { kind: "user" },
                content: [{ type: "text", text: "修复问题" }],
              },
            },
          },
          {
            type: "event",
            event: {
              seq: 3,
              time: 10_500,
              type: "assistant/message",
              data: {
                message: {
                  role: "assistant",
                  content: [
                    { type: "reasoning", text: "第一步思考" },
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
        ],
      },
    },
  ]);
  assert.equal(state.messagesBySession["s1"]?.length, 2);
  assert.equal(state.messagesBySession["s1"]?.[1]?.renderKey, stableRenderKey);

  // Tool result + mid-turn systemContext + step 2 + re-delivered step 1 & systemContext + turn end
  emit(3, [
    {
      type: "session.event",
      sessionId: "s1",
      timestamp: 10_800,
      payload: {
        type: "event",
        event: {
          seq: 4,
          time: 10_800,
          type: "tool/result",
          data: { toolCallId: "tc-1", content: "code", durationMs: 50 },
        },
      },
    },
    {
      type: "session.event",
      sessionId: "s1",
      timestamp: 10_900,
      payload: {
        type: "event",
        event: {
          seq: 5,
          time: 10_900,
          type: "user/message",
          data: {
            source: { kind: "runtime-context", form: "instructions" },
            content: [
              {
                type: "text",
                text: "<system-reminder>\nInstructions from: subdir/AGENTS.md\n</system-reminder>",
              },
            ],
          },
        },
      },
    },
    {
      type: "conversation.delta",
      sessionId: "s1",
      timestamp: 11_100,
      payload: { deltaKind: "reasoning", reasoningDelta: "第二步分析" },
    },
    {
      type: "session.event",
      sessionId: "s1",
      timestamp: 11_500,
      payload: {
        type: "event",
        event: {
          seq: 6,
          time: 11_500,
          type: "assistant/message",
          data: {
            message: {
              role: "assistant",
              content: [
                { type: "reasoning", text: "第二步分析" },
                { type: "text", text: "已修复完成" },
              ],
            },
          },
        },
      },
    },
    // Re-deliver step 1 and mid-turn systemContext: must be deduplicated without overwriting or duplicating blocks
    {
      type: "session.event",
      sessionId: "s1",
      timestamp: 11_600,
      payload: {
        type: "event",
        event: {
          seq: 3,
          time: 10_500,
          type: "assistant/message",
          data: {
            message: {
              role: "assistant",
              content: [
                { type: "reasoning", text: "第一步思考" },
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
      type: "session.event",
      sessionId: "s1",
      timestamp: 11_700,
      payload: {
        type: "event",
        event: {
          seq: 5,
          time: 10_900,
          type: "user/message",
          data: {
            source: { kind: "runtime-context", form: "instructions" },
            content: [
              {
                type: "text",
                text: "<system-reminder>\nInstructions from: subdir/AGENTS.md\n</system-reminder>",
              },
            ],
          },
        },
      },
    },
    {
      type: "session.event",
      sessionId: "s1",
      timestamp: 12_600,
      payload: {
        type: "event",
        event: {
          seq: 7,
          time: 12_600,
          type: "turn/end",
          data: { reason: { kind: "completed" } },
        },
      },
    },
  ]);

  const msgs = state.messagesBySession["s1"] ?? [];
  assert.equal(msgs.length, 2);
  const turn = msgs[1];
  assert.ok(turn);
  assert.equal(turn.renderKey, stableRenderKey);
  assert.deepEqual(turn.mergedIds, ["msg-3", "msg-5", "msg-6"]);
  assert.deepEqual(
    turn.blocks?.map((b) => b.kind),
    ["reasoning", "tools", "system_context", "reasoning", "text"],
  );
  assert.equal(turn.toolCalls?.[0]?.outputPreview, "code");
  assert.equal(turn.content, "已修复完成");
  assert.equal(turn.elapsedMs, 2500);

  // Post-turn snapshot must keep the same renderKey via mergedIds match
  emit(4, [
    {
      type: "session.snapshot",
      sessionId: "s1",
      timestamp: 12_800,
      payload: {
        running: false,
        records: [
          {
            type: "event",
            event: {
              seq: 1,
              time: 10_000,
              type: "user/message",
              data: {
                source: { kind: "user" },
                content: [{ type: "text", text: "修复问题" }],
              },
            },
          },
          {
            type: "event",
            event: {
              seq: 3,
              time: 10_500,
              type: "assistant/message",
              data: {
                message: {
                  role: "assistant",
                  content: [
                    { type: "reasoning", text: "第一步思考" },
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
          {
            type: "event",
            event: {
              seq: 4,
              time: 10_800,
              type: "tool/result",
              data: { toolCallId: "tc-1", content: "code", durationMs: 50 },
            },
          },
          {
            type: "event",
            event: {
              seq: 5,
              time: 10_900,
              type: "user/message",
              data: {
                source: { kind: "runtime-context", form: "instructions" },
                content: [
                  {
                    type: "text",
                    text: "<system-reminder>\nInstructions from: subdir/AGENTS.md\n</system-reminder>",
                  },
                ],
              },
            },
          },
          {
            type: "event",
            event: {
              seq: 6,
              time: 11_500,
              type: "assistant/message",
              data: {
                message: {
                  role: "assistant",
                  content: [
                    { type: "reasoning", text: "第二步分析" },
                    { type: "text", text: "已修复完成" },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  ]);
  assert.equal(state.messagesBySession["s1"]?.length, 2);
  assert.equal(state.messagesBySession["s1"]?.[1]?.renderKey, stableRenderKey);
  assert.deepEqual(
    state.messagesBySession["s1"]?.[1]?.blocks?.map((b) => b.kind),
    ["reasoning", "tools", "system_context", "reasoning", "text"],
  );
});

test("mergeAssistantMessageIntoList preserves renderKey and deduplicates re-delivered wire messages directly", () => {
  const list: MessageItem[] = [
    {
      id: "stream-1-0",
      renderKey: "stream-1-0",
      mergedIds: [],
      seq: 1,
      role: "assistant",
      content: "",
      blocks: [{ kind: "reasoning", text: "draft" }],
      committedBlocks: [],
      timestamp: "12:00",
      streaming: true,
    },
  ];
  const step1 = normalizeWireEventMessage(
    {
      seq: 10,
      type: "assistant/message",
      data: {
        message: {
          role: "assistant",
          content: [{ type: "reasoning", text: "step 1" }],
        },
      },
    },
    10,
  );
  const step2 = normalizeWireEventMessage(
    {
      seq: 11,
      type: "assistant/message",
      data: {
        message: {
          role: "assistant",
          content: [{ type: "text", text: "done" }],
        },
      },
    },
    11,
  );
  assert.ok(step1 && step2);

  mergeAssistantMessageIntoList(list, step1);
  mergeAssistantMessageIntoList(list, step2);
  mergeAssistantMessageIntoList(list, step1);
  mergeAssistantMessageIntoList(list, step2);

  assert.equal(list.length, 1);
  assert.equal(list[0]?.renderKey, "stream-1-0");
  assert.deepEqual(list[0]?.mergedIds, ["msg-10", "msg-11"]);
  assert.deepEqual(
    list[0]?.blocks?.map((b) => b.kind),
    ["reasoning", "text"],
  );
  assert.equal(list[0]?.content, "done");
});

test("normalizeChatHistory absorbs leading post-user systemContext items in chronological order into the following assistant turn", () => {
  const history = normalizeChatHistory({
    events: [
      {
        seq: 1,
        time: 1000,
        type: "user/message",
        data: {
          source: { kind: "user" },
          content: [{ type: "text", text: "优化流式体验" }],
        },
      },
      { seq: 2, time: 1050, type: "turn/start" },
      {
        seq: 3,
        time: 1100,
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
      {
        seq: 4,
        time: 1120,
        type: "user/message",
        data: {
          source: {
            kind: "runtime-context",
            form: "snapshot",
            sections: [{ name: "working-directory" }, { name: "sandbox" }],
          },
          content: [
            {
              type: "text",
              text: "<system-reminder>\ncwd=/repo\n</system-reminder>",
            },
          ],
        },
      },
      {
        seq: 5,
        time: 1140,
        type: "user/message",
        data: {
          source: { kind: "runtime-context", form: "catalog" },
          content: [
            {
              type: "text",
              text: "<system-reminder>\ntools catalog\n</system-reminder>",
            },
          ],
        },
      },
      {
        seq: 6,
        time: 1160,
        type: "user/message",
        data: {
          source: { kind: "time-context" },
          content: [
            {
              type: "text",
              text: "<system-reminder>\nnow=2026-12-13\n</system-reminder>",
            },
          ],
        },
      },
      {
        seq: 7,
        time: 1500,
        type: "assistant/message",
        data: {
          message: {
            role: "assistant",
            content: [
              { type: "reasoning", text: "先检查代码" },
              {
                type: "tool-call",
                id: "tc-1",
                name: "read_file",
                input: { path: "a.ts" },
              },
            ],
          },
        },
      },
      {
        seq: 8,
        time: 1800,
        type: "tool/result",
        data: { toolCallId: "tc-1", content: "ok", durationMs: 120 },
      },
      {
        seq: 9,
        time: 2100,
        type: "assistant/message",
        data: {
          message: {
            role: "assistant",
            content: [{ type: "text", text: "已完成优化" }],
          },
        },
      },
      {
        seq: 10,
        time: 2500,
        type: "turn/end",
        data: { reason: { kind: "completed" } },
      },
    ],
  });

  // User prompt + ONE unified assistant turn (zero stray standalone systemContext items above it)
  assert.equal(history.length, 2);
  assert.equal(history[0]?.role, "user");
  const turn = history[1];
  assert.ok(turn);
  assert.equal(turn.role, "assistant");
  assert.equal(turn.systemContext, undefined);
  assert.equal(turn.renderKey, "msg-3");
  assert.deepEqual(turn.mergedIds, [
    "msg-3",
    "msg-4",
    "msg-5",
    "msg-6",
    "msg-7",
    "msg-9",
  ]);
  assert.deepEqual(
    turn.blocks?.map((b) => b.kind),
    [
      "system_context",
      "system_context",
      "system_context",
      "system_context",
      "reasoning",
      "tools",
      "text",
    ],
  );
  const ctxLabels = (turn.blocks ?? [])
    .filter(
      (
        b,
      ): b is Extract<
        NonNullable<MessageItem["blocks"]>[number],
        { kind: "system_context" }
      > => b.kind === "system_context",
    )
    .map((b) => b.note.label);
  assert.deepEqual(ctxLabels, [
    "工作区指令 · AGENTS.md",
    "运行时上下文 · working-directory / sandbox",
    "工具与技能",
    "上下文 · time-context",
  ]);
  assert.equal(turn.content, "已完成优化");
  assert.equal(turn.elapsedMs, 1450);
});

test("standalone systemContext remains visible when no assistant reply exists yet, then folds cleanly on streaming and deduplicates re-delivery", () => {
  const state = {
    sessions: [makeSession()],
    messagesBySession: {},
    hosts: [],
    mcpServersByNode: {},
    terminals: [],
  } as unknown as DesktopSnapshot;

  const emit = (
    seq: number,
    events: Parameters<typeof applyElectronStreamBatch>[0]["events"],
  ) =>
    applyElectronStreamBatch(
      { seq, flushedAt: 20_000 + seq * 100, events },
      state,
      noopHooks,
    );

  const ctx1Event = {
    seq: 2,
    time: 20_100,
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
  };
  const ctx2Event = {
    seq: 3,
    time: 20_120,
    type: "user/message",
    data: {
      source: { kind: "runtime-context", form: "catalog" },
      content: [
        {
          type: "text",
          text: "<system-reminder>\ncatalog\n</system-reminder>",
        },
      ],
    },
  };

  // User prompt + 2 leading systemContext items before any assistant reply
  emit(1, [
    {
      type: "session.event",
      sessionId: "s1",
      timestamp: 20_000,
      payload: {
        type: "event",
        event: {
          seq: 1,
          time: 20_000,
          type: "user/message",
          data: {
            source: { kind: "user" },
            content: [{ type: "text", text: "hello" }],
          },
        },
      },
    },
    {
      type: "session.event",
      sessionId: "s1",
      timestamp: 20_050,
      payload: {
        type: "event",
        event: { seq: 1, time: 20_050, type: "turn/start" },
      },
    },
    {
      type: "session.event",
      sessionId: "s1",
      timestamp: 20_100,
      payload: { type: "event", event: ctx1Event },
    },
    {
      type: "session.event",
      sessionId: "s1",
      timestamp: 20_120,
      payload: { type: "event", event: ctx2Event },
    },
  ]);

  // Before the assistant starts, standalone systemContext items remain visible
  const beforeStream = state.messagesBySession["s1"] ?? [];
  assert.equal(beforeStream.length, 3);
  assert.equal(beforeStream[1]?.systemContext?.label, "工作区指令 · AGENTS.md");
  assert.equal(beforeStream[2]?.systemContext?.label, "工具与技能");

  // Same holds for normalizeChatHistory when no assistant message exists yet
  const pendingHistory = normalizeChatHistory({
    events: [
      {
        seq: 1,
        time: 20_000,
        type: "user/message",
        data: {
          source: { kind: "user" },
          content: [{ type: "text", text: "hello" }],
        },
      },
      ctx1Event,
      ctx2Event,
    ],
  });
  assert.equal(pendingHistory.length, 3);
  assert.ok(pendingHistory[1]?.systemContext);
  assert.ok(pendingHistory[2]?.systemContext);

  // First streaming delta absorbs both leading contexts into the streaming assistant placeholder
  emit(2, [
    {
      type: "conversation.delta",
      sessionId: "s1",
      timestamp: 20_200,
      payload: { deltaKind: "reasoning", reasoningDelta: "开始思考" },
    },
  ]);

  const duringStream = state.messagesBySession["s1"] ?? [];
  assert.equal(duringStream.length, 2);
  const streamingTurn = duringStream[1];
  assert.ok(streamingTurn);
  assert.equal(streamingTurn.renderKey, "msg-2");
  assert.deepEqual(streamingTurn.mergedIds, ["msg-2", "msg-3"]);
  assert.deepEqual(
    streamingTurn.blocks?.map((b) => b.kind),
    ["system_context", "system_context", "reasoning"],
  );
  assert.deepEqual(
    streamingTurn.committedBlocks?.map((b) => b.kind),
    ["system_context", "system_context"],
  );

  // Assistant wire commit + re-delivered leading systemContext events + snapshot
  emit(3, [
    {
      type: "session.event",
      sessionId: "s1",
      timestamp: 20_500,
      payload: {
        type: "event",
        event: {
          seq: 4,
          time: 20_500,
          type: "assistant/message",
          data: {
            message: {
              role: "assistant",
              content: [
                { type: "reasoning", text: "开始思考" },
                { type: "text", text: "你好" },
              ],
            },
          },
        },
      },
    },
    {
      type: "session.event",
      sessionId: "s1",
      timestamp: 20_600,
      payload: { type: "event", event: ctx1Event },
    },
    {
      type: "session.event",
      sessionId: "s1",
      timestamp: 20_610,
      payload: { type: "event", event: ctx2Event },
    },
    {
      type: "session.event",
      sessionId: "s1",
      timestamp: 20_700,
      payload: {
        type: "event",
        event: {
          seq: 5,
          time: 20_700,
          type: "turn/end",
          data: { reason: { kind: "completed" } },
        },
      },
    },
  ]);

  const afterCommit = state.messagesBySession["s1"] ?? [];
  assert.equal(afterCommit.length, 2);
  const finalTurn = afterCommit[1];
  assert.ok(finalTurn);
  assert.equal(finalTurn.renderKey, "msg-2");
  assert.deepEqual(finalTurn.mergedIds, ["msg-2", "msg-3", "msg-4"]);
  assert.deepEqual(
    finalTurn.blocks?.map((b) => b.kind),
    ["system_context", "system_context", "reasoning", "text"],
  );
  assert.equal(finalTurn.content, "你好");

  // Snapshot after completion preserves renderKey and unified blocks cleanly
  emit(4, [
    {
      type: "session.snapshot",
      sessionId: "s1",
      timestamp: 20_800,
      payload: {
        running: false,
        records: [
          {
            type: "event",
            event: {
              seq: 1,
              time: 20_000,
              type: "user/message",
              data: {
                source: { kind: "user" },
                content: [{ type: "text", text: "hello" }],
              },
            },
          },
          { type: "event", event: ctx1Event },
          { type: "event", event: ctx2Event },
          {
            type: "event",
            event: {
              seq: 4,
              time: 20_500,
              type: "assistant/message",
              data: {
                message: {
                  role: "assistant",
                  content: [
                    { type: "reasoning", text: "开始思考" },
                    { type: "text", text: "你好" },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  ]);

  const afterSnapshot = state.messagesBySession["s1"] ?? [];
  assert.equal(afterSnapshot.length, 2);
  assert.equal(afterSnapshot[1]?.renderKey, "msg-2");
  assert.deepEqual(
    afterSnapshot[1]?.blocks?.map((b) => b.kind),
    ["system_context", "system_context", "reasoning", "text"],
  );
});

test("mid-turn system_context arriving during active streaming preserves chronological order when step commits", () => {
  const state = {
    sessions: [makeSession()],
    messagesBySession: {},
    hosts: [],
    mcpServersByNode: {},
    terminals: [],
  } as unknown as DesktopSnapshot;

  const emit = (
    seq: number,
    events: Parameters<typeof applyElectronStreamBatch>[0]["events"],
  ) =>
    applyElectronStreamBatch(
      { seq, flushedAt: 30_000 + seq * 100, events },
      state,
      noopHooks,
    );

  // User prompt + turn start + step 1 streaming deltas (NOT yet committed by assistant/message)
  emit(1, [
    {
      type: "session.event",
      sessionId: "s1",
      timestamp: 30_000,
      payload: {
        type: "event",
        event: {
          seq: 1,
          time: 30_000,
          type: "user/message",
          data: {
            source: { kind: "user" },
            content: [{ type: "text", text: "检查测试" }],
          },
        },
      },
    },
    {
      type: "session.event",
      sessionId: "s1",
      timestamp: 30_050,
      payload: {
        type: "event",
        event: { seq: 2, time: 30_050, type: "turn/start" },
      },
    },
    {
      type: "conversation.delta",
      sessionId: "s1",
      timestamp: 30_100,
      payload: { deltaKind: "reasoning", reasoningDelta: "先执行检查" },
    },
    {
      type: "conversation.delta",
      sessionId: "s1",
      timestamp: 30_150,
      payload: {
        deltaKind: "tool-call",
        tool: {
          type: "tool-call",
          id: "tc-1",
          name: "bash",
          arguments: { command: "pnpm test" },
        },
      },
    },
  ]);

  // Mid-turn system_context arrives while step 1 is still streaming (before step 1 assistant/message)
  emit(2, [
    {
      type: "session.event",
      sessionId: "s1",
      timestamp: 30_200,
      payload: {
        type: "event",
        event: {
          seq: 4,
          time: 30_200,
          type: "user/message",
          data: {
            source: {
              kind: "runtime-context",
              form: "notice",
              summary: "工作区已变更",
            },
            content: [
              {
                type: "text",
                text: "<system-reminder>\nfile modified\n</system-reminder>",
              },
            ],
          },
        },
      },
    },
  ]);

  const midStream = state.messagesBySession["s1"]?.[1];
  assert.ok(midStream);
  assert.equal(midStream.streaming, true);
  // Live view shows streaming step blocks followed by mid-turn system_context,
  // and committedBlocks must NOT jump system_context ahead of the uncommitted step.
  assert.deepEqual(
    midStream.blocks?.map((b) => b.kind),
    ["reasoning", "tools", "system_context"],
  );
  assert.deepEqual(midStream.committedBlocks ?? [], []);

  // Step 1 wire assistant/message commits now -> chronological order preserved without duplication
  emit(3, [
    {
      type: "session.event",
      sessionId: "s1",
      timestamp: 30_300,
      payload: {
        type: "event",
        event: {
          seq: 3,
          time: 30_300,
          type: "assistant/message",
          data: {
            message: {
              role: "assistant",
              content: [
                { type: "reasoning", text: "先执行检查" },
                {
                  type: "tool-call",
                  id: "tc-1",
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
      type: "session.event",
      sessionId: "s1",
      timestamp: 30_400,
      payload: {
        type: "event",
        event: {
          seq: 5,
          time: 30_400,
          type: "assistant/message",
          data: {
            message: {
              role: "assistant",
              content: [{ type: "text", text: "检查完成" }],
            },
          },
        },
      },
    },
  ]);

  const finalTurn = state.messagesBySession["s1"]?.[1];
  assert.ok(finalTurn);
  assert.deepEqual(
    finalTurn.blocks?.map((b) => b.kind),
    ["reasoning", "tools", "system_context", "text"],
  );
  assert.deepEqual(
    finalTurn.committedBlocks?.map((b) => b.kind),
    ["reasoning", "tools", "system_context", "text"],
  );
  const ctxBlk = finalTurn.blocks?.[2];
  assert.equal(ctxBlk?.kind, "system_context");
  if (ctxBlk?.kind === "system_context") {
    assert.equal(ctxBlk.note.label, "系统提示 · 工作区已变更");
  }
});

test("applyToolResultToMessages extracts exitCode from explicit exitCode / exit_code fields and updates blocks", () => {
  const makeAssistantWithTool = (id: string): MessageItem => ({
    id: `m-${id}`,
    seq: 2,
    role: "assistant",
    content: "",
    timestamp: "10:00",
    toolCalls: [
      {
        id,
        name: "bash",
        summary: "pnpm test",
        status: "running",
        durationMs: 0,
      },
    ],
    tools: [
      {
        id,
        name: "bash",
        summary: "pnpm test",
        status: "running",
        durationMs: 0,
      },
    ],
    blocks: [
      {
        kind: "tools",
        tools: [
          {
            id,
            name: "bash",
            summary: "pnpm test",
            status: "running",
            durationMs: 0,
          },
        ],
      },
    ],
    committedBlocks: [
      {
        kind: "tools",
        tools: [
          {
            id,
            name: "bash",
            summary: "pnpm test",
            status: "running",
            durationMs: 0,
          },
        ],
      },
    ],
  });

  // 1. Explicit camelCase exitCode (non-zero error)
  const msgs1 = [makeAssistantWithTool("tc-1")];
  const ok1 = applyToolResultToMessages(msgs1, {
    type: "tool/result",
    data: {
      toolCallId: "tc-1",
      isError: true,
      exitCode: 2,
      content: "test failed",
      durationMs: 420,
    },
  });
  assert.equal(ok1, true);
  assert.equal(msgs1[0]?.toolCalls?.[0]?.status, "error");
  assert.equal(msgs1[0]?.toolCalls?.[0]?.exitCode, 2);
  assert.equal(msgs1[0]?.tools?.[0]?.exitCode, 2);
  const blk1 = msgs1[0]?.blocks?.[0];
  assert.equal(blk1?.kind, "tools");
  if (blk1?.kind === "tools") assert.equal(blk1.tools[0]?.exitCode, 2);
  const cBlk1 = msgs1[0]?.committedBlocks?.[0];
  assert.equal(cBlk1?.kind, "tools");
  if (cBlk1?.kind === "tools") assert.equal(cBlk1.tools[0]?.exitCode, 2);

  // 2. Explicit snake_case exit_code (including 0) and ignoring invalid float exitCode
  const msgs2 = [makeAssistantWithTool("tc-2")];
  const ok2 = applyToolResultToMessages(msgs2, {
    type: "tool_result",
    data: {
      toolCallId: "tc-2",
      exitCode: 1.5,
      exit_code: 0,
      content: "ok",
      durationMs: 80,
    },
  });
  assert.equal(ok2, true);
  assert.equal(msgs2[0]?.toolCalls?.[0]?.status, "done");
  assert.equal(msgs2[0]?.toolCalls?.[0]?.exitCode, 0);
});

test("applyToolResultToMessages falls back to regex exit code extraction only for error status", () => {
  const makeAssistantWithTool = (id: string): MessageItem => ({
    id: `m-${id}`,
    seq: 2,
    role: "assistant",
    content: "",
    timestamp: "10:00",
    toolCalls: [
      {
        id,
        name: "bash",
        summary: "run build",
        status: "running",
        durationMs: 0,
      },
    ],
    blocks: [
      {
        kind: "tools",
        tools: [
          {
            id,
            name: "bash",
            summary: "run build",
            status: "running",
            durationMs: 0,
          },
        ],
      },
    ],
  });

  // Error output with "exited with code 127"
  const msgsErr1 = [makeAssistantWithTool("tc-err-1")];
  applyToolResultToMessages(msgsErr1, {
    type: "tool/result",
    data: {
      toolCallId: "tc-err-1",
      isError: true,
      content: "zsh: command not found: foo\nCommand exited with code 127",
    },
  });
  assert.equal(msgsErr1[0]?.toolCalls?.[0]?.exitCode, 127);

  // Error output with "exit code: -1"
  const msgsErr2 = [makeAssistantWithTool("tc-err-2")];
  applyToolResultToMessages(msgsErr2, {
    type: "tool/result",
    data: {
      toolCallId: "tc-err-2",
      error: "process terminated with exit code: -1",
    },
  });
  assert.equal(msgsErr2[0]?.toolCalls?.[0]?.exitCode, -1);

  // Non-error output mentioning "exit code 1" should NOT extract exitCode
  const msgsOk = [makeAssistantWithTool("tc-ok")];
  applyToolResultToMessages(msgsOk, {
    type: "tool/result",
    data: {
      toolCallId: "tc-ok",
      content:
        "Documenting behavior: command returns exit code 1 when flag is missing",
    },
  });
  assert.equal(msgsOk[0]?.toolCalls?.[0]?.status, "done");
  assert.equal(msgsOk[0]?.toolCalls?.[0]?.exitCode, undefined);
});

test("live stream keeps tool running on assistant/message, unpacks nested tool/result, and computes durationMs", () => {
  const state = {
    sessions: [makeSession("s1")],
    messagesBySession: {},
    hosts: [],
    mcpServersByNode: {},
    terminals: [],
  } as unknown as DesktopSnapshot;

  // Step 1: assistant/message emits two parallel tool calls with server time=50_000
  applyElectronStreamBatch(
    {
      seq: 1,
      flushedAt: 50_010,
      events: [
        {
          type: "session.event",
          sessionId: "s1",
          timestamp: 50_000,
          payload: {
            type: "event",
            event: {
              seq: 1,
              time: 50_000,
              type: "assistant/message",
              data: {
                message: {
                  role: "assistant",
                  content: [
                    {
                      type: "tool-call",
                      id: "tc-1",
                      name: "read_file",
                      input: { path: "a.ts" },
                    },
                    {
                      type: "tool-call",
                      id: "tc-2",
                      name: "bash",
                      input: { command: "pnpm lint" },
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

  const afterCall = state.messagesBySession["s1"]?.[0];
  assert.equal(afterCall?.toolCalls?.[0]?.status, "running");
  assert.equal(afterCall?.toolCalls?.[1]?.status, "running");

  // Step 2: nested tool/result arrives for tc-2 first (error) and tc-1 second (done)
  applyElectronStreamBatch(
    {
      seq: 2,
      flushedAt: 50_900,
      events: [
        {
          type: "session.event",
          sessionId: "s1",
          timestamp: 50_400,
          payload: {
            type: "event",
            event: {
              seq: 2,
              time: 50_420,
              type: "tool/result",
              data: {
                message: {
                  role: "tool",
                  source: { kind: "tool", callId: "tc-2" },
                  content: [{ type: "text", text: "lint error on line 4" }],
                  isError: true,
                },
                meta: { exit_code: 1 },
              },
            },
          },
        },
        {
          type: "session.event",
          sessionId: "s1",
          timestamp: 50_850,
          payload: {
            type: "event",
            event: {
              seq: 3,
              time: 50_880,
              type: "tool/result",
              data: {
                message: {
                  role: "tool",
                  toolCallId: "tc-1",
                  content: [{ type: "text", text: "export const a = 1;" }],
                  isError: false,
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

  const finalMsg = state.messagesBySession["s1"]?.[0];
  assert.equal(finalMsg?.toolCalls?.[0]?.id, "tc-1");
  assert.equal(finalMsg?.toolCalls?.[0]?.status, "done");
  assert.equal(finalMsg?.toolCalls?.[0]?.outputPreview, "export const a = 1;");
  assert.equal(finalMsg?.toolCalls?.[0]?.durationMs, 880);

  assert.equal(finalMsg?.toolCalls?.[1]?.id, "tc-2");
  assert.equal(finalMsg?.toolCalls?.[1]?.status, "error");
  assert.equal(finalMsg?.toolCalls?.[1]?.outputPreview, "lint error on line 4");
  assert.equal(finalMsg?.toolCalls?.[1]?.exitCode, 1);
  assert.equal(finalMsg?.toolCalls?.[1]?.durationMs, 420);
});

test("session auto-title syncs from snapshot projections/records, session/title event, and session.projections changes", () => {
  const state = {
    sessions: [{ ...makeSession("s1"), title: "新会话" }],
    messagesBySession: {},
    hosts: [],
    mcpServersByNode: {},
    terminals: [],
  } as unknown as DesktopSnapshot;

  // 1. Snapshot with projections.values.title
  applyElectronStreamBatch(
    {
      seq: 1,
      flushedAt: 1000,
      events: [
        {
          type: "session.snapshot",
          sessionId: "s1",
          timestamp: 1000,
          payload: {
            running: false,
            records: [],
            projections: { values: { title: "快照投影标题" } },
          },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(state.sessions[0]?.title, "快照投影标题");

  // 2. Snapshot fallback to trailing session/title event in records
  applyElectronStreamBatch(
    {
      seq: 2,
      flushedAt: 2000,
      events: [
        {
          type: "session.snapshot",
          sessionId: "s1",
          timestamp: 2000,
          payload: {
            running: false,
            records: [
              {
                type: "event",
                event: {
                  seq: 1,
                  type: "session/title",
                  data: { title: "旧标题" },
                },
              },
              {
                type: "event",
                event: {
                  seq: 2,
                  type: "session/title",
                  data: { title: "记录末尾标题" },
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
  assert.equal(state.sessions[0]?.title, "记录末尾标题");

  // 3. Real-time session/title event
  const c1 = applyElectronStreamBatch(
    {
      seq: 3,
      flushedAt: 3000,
      events: [
        {
          type: "session.event",
          sessionId: "s1",
          timestamp: 3000,
          payload: {
            type: "event",
            event: {
              seq: 3,
              type: "session/title",
              data: { title: "实时事件标题" },
            },
          },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(c1, true);
  assert.equal(state.sessions[0]?.title, "实时事件标题");

  // 4. Real-time session.projections changes (key === 'title')
  const c2 = applyElectronStreamBatch(
    {
      seq: 4,
      flushedAt: 4000,
      events: [
        {
          type: "session.projections",
          sessionId: "s1",
          timestamp: 4000,
          payload: {
            changes: [{ key: "title", val: "投影增量标题" }],
          },
        },
      ],
    },
    state,
    noopHooks,
  );
  assert.equal(c2, true);
  assert.equal(state.sessions[0]?.title, "投影增量标题");
});

test("mergeSnapshotMessages preserves earlier turns when DSH snapshot delivers a trailing window and excludes non-append compaction surfaceOp events", () => {
  const prev: MessageItem[] = [
    { id: "msg-1", seq: 1, role: "user", content: "Turn 1 prompt", timestamp: "10:00" },
    { id: "msg-2", seq: 2, role: "assistant", content: "Turn 1 answer", timestamp: "10:01" },
    { id: "msg-10", seq: 10, role: "user", content: "Turn 2 prompt", timestamp: "10:05" },
    { id: "u-999", seq: 11, role: "user", content: "Pending optimistic prompt", timestamp: "10:06" },
  ];
  const tailWindow: MessageItem[] = [
    { id: "msg-10", seq: 10, role: "user", content: "Turn 2 prompt", timestamp: "10:05" },
    { id: "msg-11", seq: 11, role: "assistant", content: "Turn 2 answer", timestamp: "10:06" },
  ];
  const merged = mergeSnapshotMessages(prev, tailWindow);
  assert.deepEqual(
    merged.map((m) => m.id),
    ["msg-1", "msg-2", "msg-10", "msg-11", "u-999"],
  );

  // Non-append compaction replacement events must be skipped from human transcript
  const compacted = normalizeWireEventMessage({
    seq: 20,
    type: "assistant/message",
    surfaceOp: "replace",
    data: {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Compacted summary blob" }],
      },
    },
  });
  assert.equal(compacted, null);

  const appended = normalizeWireEventMessage({
    seq: 21,
    type: "assistant/message",
    surfaceOp: "append",
    data: {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Real reply" }],
      },
    },
  });
  assert.equal(appended?.content, "Real reply");
});

test("mergeSnapshotMessages matches only new authoritative messages and deduplicates attachment-only optimistic prompts", () => {
  // Repeated prompt text must not consume an older authoritative message that already existed.
  const prevRepeated: MessageItem[] = [
    { id: "msg-1", seq: 1, role: "user", content: "继续", timestamp: "10:00" },
    { id: "msg-2", seq: 2, role: "assistant", content: "done", timestamp: "10:01" },
    { id: "u-old", seq: 3, role: "user", content: "继续", timestamp: "10:02" },
  ];
  const upcomingRepeated: MessageItem[] = [
    { id: "msg-1", seq: 1, role: "user", content: "继续", timestamp: "10:00" },
    { id: "msg-2", seq: 2, role: "assistant", content: "done", timestamp: "10:01" },
    { id: "msg-3", seq: 3, role: "user", content: "继续", timestamp: "10:02" },
  ];
  const matched = mergeSnapshotMessages(prevRepeated, upcomingRepeated);
  assert.deepEqual(
    matched.map((m) => m.id),
    ["msg-1", "msg-2", "msg-3"],
  );
  assert.equal(matched[2]?.renderKey, "u-old");

  // When the authoritative echo has not arrived yet, keep the optimistic message instead of dropping it.
  const notYetEchoed = mergeSnapshotMessages(prevRepeated, [
    { id: "msg-1", seq: 1, role: "user", content: "继续", timestamp: "10:00" },
    { id: "msg-2", seq: 2, role: "assistant", content: "done", timestamp: "10:01" },
  ]);
  assert.deepEqual(
    notYetEchoed.map((m) => m.id),
    ["msg-1", "msg-2", "u-old"],
  );

  // Attachment-only optimistic prompt (empty clean text) matches the authoritative attachment message.
  const attachment = {
    id: "att-user",
    kind: "file" as const,
    label: "main.ts",
    filePath: "src/main.ts",
  };
  const prevAttachments: MessageItem[] = [
    { id: "msg-1", seq: 1, role: "user", content: "first", timestamp: "10:00" },
    { id: "msg-2", seq: 2, role: "assistant", content: "ok", timestamp: "10:01" },
    {
      id: "u-att",
      seq: 3,
      role: "user",
      content: "",
      attachments: [attachment],
      timestamp: "10:02",
    },
  ];
  const nextAttachments: MessageItem[] = [
    { id: "msg-1", seq: 1, role: "user", content: "first", timestamp: "10:00" },
    { id: "msg-2", seq: 2, role: "assistant", content: "ok", timestamp: "10:01" },
    {
      id: "msg-3",
      seq: 3,
      role: "user",
      content: "",
      attachments: [{ ...attachment, id: "att-server" }],
      timestamp: "10:02",
    },
  ];
  const mergedAttachment = mergeSnapshotMessages(
    prevAttachments,
    nextAttachments,
  );
  assert.deepEqual(
    mergedAttachment.map((m) => m.id),
    ["msg-1", "msg-2", "msg-3"],
  );
  assert.equal(mergedAttachment[2]?.renderKey, "u-att");
});
