import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { SessionItem } from "../renderer/bridge/types.ts";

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

const { createAcpSessionPoller } = await import(
  "../renderer/bridge/electron-acp.ts"
);
const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { diffRevisionKey } = await import(
  "../renderer/bridge/dsh-normalizers.ts"
);

function makeSession(
  id: string,
  patch: Partial<SessionItem> = {},
): SessionItem {
  return {
    id,
    title: id,
    hostId: "local",
    hostName: "local",
    isRemote: false,
    project: "metis",
    cwd: "/work/metis",
    branch: "main",
    status: "idle",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    updatedAtMs: 1000,
    provider: "acp:agy",
    telemetry: {
      hostName: "local",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: "",
    },
    ...patch,
  };
}

function makeAcpApi(
  handler: (req: {
    nodeId: string;
    sessionId: string;
    sinceSeq?: number;
  }) => Promise<{ ok: boolean; data?: unknown }>,
) {
  return {
    runtime: {
      engines: async () => ({ ok: true, data: { engines: [] } }),
      sessionEvents: handler,
    },
  } as never;
}

test("ACP historical replay preserves real env.timestamp, settles streaming across multi-turn + system notice, and never marks unread", async () => {
  const state = buildInitialLiveSnapshot();
  state.activeSessionId = "other-session";
  state.sessions = [makeSession("acp-agy-1", { status: "idle" })];

  const base = 1_700_000_000_000;
  const events = [
    {
      seq: 1,
      sessionId: "acp-agy-1",
      protocol: "acp",
      timestampMs: base + 1000,
      kind: "user_message",
      text: "Turn 1 prompt",
    },
    {
      seq: 2,
      sessionId: "acp-agy-1",
      protocol: "acp",
      timestampMs: base + 1200,
      kind: "assistant_delta",
      text: "Spawning child...",
    },
    // Intermediate system notice ("子代理通知") must settle assistant #1 without leaking streaming: true
    {
      seq: 3,
      sessionId: "acp-agy-1",
      protocol: "acp",
      timestampMs: base + 6000,
      kind: "system_notice",
      id: "sys-1",
      label: "system",
      detail: "Child completed work",
      subagentRole: "system",
    },
    {
      seq: 4,
      sessionId: "acp-agy-1",
      protocol: "acp",
      timestampMs: base + 6200,
      kind: "assistant_delta",
      text: "Summarizing child result.",
    },
    {
      seq: 5,
      sessionId: "acp-agy-1",
      protocol: "acp",
      timestampMs: base + 9000,
      kind: "state_change",
      state: "idle",
    },
    {
      seq: 6,
      sessionId: "acp-agy-1",
      protocol: "acp",
      timestampMs: base + 20_000,
      kind: "user_message",
      text: "Turn 2 prompt",
    },
    {
      seq: 7,
      sessionId: "acp-agy-1",
      protocol: "acp",
      timestampMs: base + 20_500,
      kind: "assistant_delta",
      text: "Turn 2 answer",
    },
    {
      seq: 8,
      sessionId: "acp-agy-1",
      protocol: "acp",
      timestampMs: base + 24_000,
      kind: "state_change",
      state: "idle",
    },
  ];

  const poller = createAcpSessionPoller({
    api: makeAcpApi(async () => ({
      ok: true,
      data: {
        sessionId: "acp-agy-1",
        protocol: "acp",
        lastSeq: 8,
        hasMore: false,
        state: "idle",
        events,
      },
    })),
    state,
    emit: () => {},
    now: () => base + 999_999,
  });

  await poller.pollOnce("local", "acp-agy-1");

  const msgs = state.messagesBySession["acp-agy-1"] ?? [];
  assert.equal(msgs.length, 6);
  // Every assistant message must have streaming === false and accurate historical timestamps (not `now()`)
  const a1 = msgs[1]!;
  const sys = msgs[2]!;
  const a2 = msgs[3]!;
  const a3 = msgs[5]!;

  assert.equal(a1.role, "assistant");
  assert.equal(a1.streaming, false);
  assert.equal(a1.createdAt, base + 1200);
  assert.equal(a1.startedAt, base + 1000);
  assert.equal(a1.elapsedMs, 5000);

  assert.equal(sys.systemContext?.label, "子代理通知");

  assert.equal(a2.role, "assistant");
  assert.equal(a2.streaming, false);
  assert.equal(a2.startedAt, base + 6000);
  assert.equal(a2.elapsedMs, 3000);

  assert.equal(a3.role, "assistant");
  assert.equal(a3.streaming, false);
  assert.equal(a3.startedAt, base + 20_000);
  assert.equal(a3.elapsedMs, 4000);

  // Historical replay must NEVER mark unread or bump diffRevisionByCwd
  assert.equal(state.sessions[0]?.unread, false);
  assert.equal(
    state.diffRevisionByCwd?.[diffRevisionKey("local", "/work/metis")] ?? 0,
    0,
  );

  poller.dispose();
});

test("ACP optimistic user match settles prior streaming assistant before early return and full replay resets turn-start tracking", async () => {
  const state = buildInitialLiveSnapshot();
  state.activeSessionId = "acp-agy-2";
  state.sessions = [makeSession("acp-agy-2", { status: "running" })];

  const base = 1_700_000_100_000;
  // Pre-seed: an unsettled streaming assistant from turn 1 + an optimistic user prompt for turn 2
  state.messagesBySession["acp-agy-2"] = [
    {
      id: "acp-u-acp-agy-2-1",
      seq: 1,
      role: "user",
      content: "Turn 1",
      timestamp: "10:00",
      createdAt: base,
    },
    {
      id: "acp-a-1",
      seq: 2,
      role: "assistant",
      content: "Turn 1 reply",
      timestamp: "10:00",
      createdAt: base + 100,
      startedAt: base,
      streaming: true,
    },
    {
      id: "u-opt-2",
      seq: 3,
      role: "user",
      content: "Turn 2",
      timestamp: "10:01",
      createdAt: base + 5000,
    },
  ];

  let step = 0;
  const poller = createAcpSessionPoller({
    api: makeAcpApi(async () => {
      step += 1;
      if (step === 1) {
        return {
          ok: true,
          data: {
            sessionId: "acp-agy-2",
            protocol: "acp",
            lastSeq: 4,
            hasMore: false,
            state: "running",
            events: [
              {
                seq: 3,
                sessionId: "acp-agy-2",
                protocol: "acp",
                timestampMs: base + 5000,
                kind: "user_message",
                text: "Turn 2",
              },
              {
                seq: 4,
                sessionId: "acp-agy-2",
                protocol: "acp",
                timestampMs: base + 5200,
                kind: "assistant_delta",
                text: "Turn 2 answer",
              },
            ],
          },
        };
      }
      // Step 2: server truncated full replay
      return {
        ok: true,
        data: {
          sessionId: "acp-agy-2",
          protocol: "acp",
          lastSeq: 5,
          hasMore: false,
          truncated: true,
          state: "idle",
          events: [
            {
              seq: 1,
              sessionId: "acp-agy-2",
              protocol: "acp",
              timestampMs: base,
              kind: "user_message",
              text: "Turn 1",
            },
            {
              seq: 2,
              sessionId: "acp-agy-2",
              protocol: "acp",
              timestampMs: base + 100,
              kind: "assistant_delta",
              text: "Turn 1 reply",
            },
            {
              seq: 3,
              sessionId: "acp-agy-2",
              protocol: "acp",
              timestampMs: base + 5000,
              kind: "user_message",
              text: "Turn 2",
            },
            {
              seq: 4,
              sessionId: "acp-agy-2",
              protocol: "acp",
              timestampMs: base + 5200,
              kind: "assistant_delta",
              text: "Turn 2 answer",
            },
            {
              seq: 5,
              sessionId: "acp-agy-2",
              protocol: "acp",
              timestampMs: base + 8000,
              kind: "state_change",
              state: "idle",
            },
          ],
        },
      };
    }),
    state,
    emit: () => {},
    now: () => base + 90_000,
  });

  await poller.pollOnce("local", "acp-agy-2");
  const msgs1 = state.messagesBySession["acp-agy-2"] ?? [];
  assert.equal(msgs1[1]?.streaming, false);
  assert.equal(msgs1[1]?.elapsedMs, 5000);
  assert.equal(msgs1[3]?.streaming, true);
  assert.equal(msgs1[3]?.startedAt, base + 5000);

  await poller.pollOnce("local", "acp-agy-2");
  const msgs2 = state.messagesBySession["acp-agy-2"] ?? [];
  assert.equal(msgs2.length, 4);
  assert.equal(msgs2[1]?.streaming, false);
  assert.equal(msgs2[1]?.elapsedMs, 5000);
  assert.equal(msgs2[3]?.streaming, false);
  assert.equal(msgs2[3]?.startedAt, base + 5000);
  assert.equal(msgs2[3]?.elapsedMs, 3000);

  poller.dispose();
});

test("ACP late cancel events after optimistic user message update original assistant and reconcile user bubble without duplicates", async () => {
  const state = buildInitialLiveSnapshot();
  state.activeSessionId = "acp-agy-cancel";
  state.sessions = [makeSession("acp-agy-cancel", { status: "running" })];

  const base = 1_700_000_300_000;
  let step = 0;
  const poller = createAcpSessionPoller({
    api: makeAcpApi(async () => {
      step += 1;
      if (step === 1) {
        return {
          ok: true,
          data: {
            sessionId: "acp-agy-cancel",
            protocol: "acp",
            state: "running",
            lastSeq: 3,
            hasMore: false,
            events: [
              {
                seq: 1,
                sessionId: "acp-agy-cancel",
                protocol: "acp",
                timestampMs: base,
                kind: "user_message",
                text: "启动任务",
              },
              {
                seq: 2,
                sessionId: "acp-agy-cancel",
                protocol: "acp",
                timestampMs: base + 1000,
                kind: "assistant_delta",
                text: "开始执行",
              },
              {
                seq: 3,
                sessionId: "acp-agy-cancel",
                protocol: "acp",
                timestampMs: base + 2000,
                kind: "tool_call",
                callId: "tc-build",
                name: "run_command",
                summary: "build",
                toolKind: "execute",
                status: "running",
              },
            ],
          },
        };
      }
      if (step === 2) {
        return {
          ok: true,
          data: {
            sessionId: "acp-agy-cancel",
            protocol: "acp",
            state: "idle",
            lastSeq: 6,
            hasMore: false,
            events: [
              {
                seq: 4,
                sessionId: "acp-agy-cancel",
                protocol: "acp",
                timestampMs: base + 300_000,
                kind: "tool_call",
                callId: "tc-build",
                name: "run_command",
                summary: "build",
                toolKind: "execute",
                status: "error",
              },
              {
                seq: 5,
                sessionId: "acp-agy-cancel",
                protocol: "acp",
                timestampMs: base + 300_000,
                kind: "state_change",
                state: "idle",
              },
              {
                seq: 6,
                sessionId: "acp-agy-cancel",
                protocol: "acp",
                timestampMs: base + 300_100,
                kind: "tool_call",
                callId: "tc-build",
                name: "run_command",
                summary: "build",
                toolKind: "execute",
                status: "error",
                rawOutput: { output: "Command canceled", exit_code: -1 },
              },
            ],
          },
        };
      }
      return {
        ok: true,
        data: {
          sessionId: "acp-agy-cancel",
          protocol: "acp",
          state: "idle",
          lastSeq: 10,
          hasMore: false,
          events: [
            {
              seq: 7,
              sessionId: "acp-agy-cancel",
              protocol: "acp",
              timestampMs: base + 300_400,
              kind: "user_message",
              text: "刚才卡住了，继续",
            },
            {
              seq: 8,
              sessionId: "acp-agy-cancel",
              protocol: "acp",
              timestampMs: base + 300_400,
              kind: "state_change",
              state: "running",
            },
            {
              seq: 9,
              sessionId: "acp-agy-cancel",
              protocol: "acp",
              timestampMs: base + 301_000,
              kind: "assistant_delta",
              text: "收到，继续",
            },
            {
              seq: 10,
              sessionId: "acp-agy-cancel",
              protocol: "acp",
              timestampMs: base + 302_000,
              kind: "state_change",
              state: "idle",
            },
          ],
        },
      };
    }),
    state,
    emit: () => {},
    now: () => base + 900_000,
  });

  await poller.pollOnce("local", "acp-agy-cancel");
  const listAfterTurn = state.messagesBySession["acp-agy-cancel"] ?? [];
  assert.equal(listAfterTurn.length, 2);
  const originalAssistant = listAfterTurn[1]!;
  assert.equal(originalAssistant.role, "assistant");
  assert.equal(originalAssistant.streaming, true);

  // Simulate desktop stopSession: markStepEnded clears streaming + status idle,
  // then the user sends a follow-up prompt (optimistic bubble at the tail).
  originalAssistant.streaming = false;
  state.sessions[0]!.status = "idle";
  listAfterTurn.push({
    id: "u-opt-cancel",
    seq: 99,
    role: "user",
    content: "刚才卡住了，继续",
    timestamp: "10:05",
    createdAt: base + 300_350,
  });

  // Cancellation events arrive while the optimistic bubble is pending.
  await poller.pollOnce("local", "acp-agy-cancel");
  const listAfterCancel = state.messagesBySession["acp-agy-cancel"] ?? [];
  assert.equal(listAfterCancel.length, 3);
  assert.equal(listAfterCancel[1], originalAssistant);
  assert.equal(listAfterCancel[1]?.streaming, false);
  assert.equal(listAfterCancel[1]?.elapsedMs, 300_000);
  const toolBlocks = (originalAssistant.blocks ?? []).filter(
    (block) => block.kind === "tools",
  );
  assert.equal(toolBlocks.length, 1);
  const tools = toolBlocks[0]!.kind === "tools" ? toolBlocks[0]!.tools : [];
  assert.equal(tools.length, 1);
  assert.equal(tools[0]?.id, "tc-build");
  assert.equal(tools[0]?.status, "error");
  assert.ok(tools[0]?.outputPreview?.includes("Command canceled"));
  assert.equal(listAfterCancel[2]?.id, "u-opt-cancel");

  // Next poll brings the authoritative user message + assistant reply.
  await poller.pollOnce("local", "acp-agy-cancel");
  const finalList = state.messagesBySession["acp-agy-cancel"] ?? [];
  assert.deepEqual(
    finalList.map((m) => m.role),
    ["user", "assistant", "user", "assistant"],
  );
  const followUpUsers = finalList.filter(
    (m) => m.role === "user" && m.content === "刚才卡住了，继续",
  );
  assert.equal(followUpUsers.length, 1);
  assert.ok(followUpUsers[0]?.id.startsWith("metis-u-acp-agy-cancel-7"));
  assert.equal(followUpUsers[0]?.renderKey, "u-opt-cancel");
  assert.equal(finalList[3]?.content, "收到，继续");

  poller.dispose();
});

test("unified runtime events apply late cancel events before pending optimistic user bubble", async () => {
  const state = buildInitialLiveSnapshot();
  const sessionId = "acp-codex-cancel-1";
  state.activeSessionId = sessionId;
  state.sessions = [
    makeSession(sessionId, { status: "running", provider: "acp:codex" }),
  ];

  const base = 1_700_000_500_000;
  let step = 0;
  const api = makeAcpApi(async () => ({ ok: false, error: "unexpected legacy call" }));
  (api as unknown as {
    runtime?: {
      sessionEvents: (req: {
        sessionId: string;
        sinceSeq?: number;
      }) => Promise<{ ok: boolean; data?: unknown }>;
    };
  }).runtime = {
    sessionEvents: async () => {
      step += 1;
      if (step === 1) {
        return {
          ok: true,
          data: {
            sessionId,
            protocol: "acp",
            state: "running",
            lastSeq: 3,
            hasMore: false,
            events: [
              {
                seq: 1,
                sessionId,
                protocol: "acp",
                timestampMs: base,
                kind: "user_message",
                text: "开始",
              },
              {
                seq: 2,
                sessionId,
                protocol: "acp",
                timestampMs: base + 1000,
                kind: "assistant_delta",
                messageId: "a-1",
                text: "执行中",
              },
              {
                seq: 3,
                sessionId,
                protocol: "acp",
                timestampMs: base + 2000,
                kind: "tool_call",
                callId: "tc-run",
                name: "run_command",
                status: "running",
              },
            ],
          },
        };
      }
      if (step === 2) {
        return {
          ok: true,
          data: {
            sessionId,
            protocol: "acp",
            state: "idle",
            lastSeq: 5,
            hasMore: false,
            events: [
              {
                seq: 4,
                sessionId,
                protocol: "acp",
                timestampMs: base + 300_000,
                kind: "tool_call",
                callId: "tc-run",
                name: "run_command",
                status: "error",
                outputPreview: "Command canceled",
              },
              {
                seq: 5,
                sessionId,
                protocol: "acp",
                timestampMs: base + 300_000,
                kind: "turn_complete",
                stopReason: "cancelled",
              },
            ],
          },
        };
      }
      return {
        ok: true,
        data: {
          sessionId,
          protocol: "acp",
          state: "running",
          lastSeq: 7,
          hasMore: false,
          events: [
            {
              seq: 6,
              sessionId,
              protocol: "acp",
              timestampMs: base + 300_400,
              kind: "user_message",
              text: "刚才卡住了，继续",
            },
            {
              seq: 7,
              sessionId,
              protocol: "acp",
              timestampMs: base + 301_000,
              kind: "assistant_delta",
              messageId: "a-2",
              text: "收到，继续",
            },
          ],
        },
      };
    },
  };

  const poller = createAcpSessionPoller({
    api,
    state,
    emit: () => {},
    now: () => base + 900_000,
  });

  await poller.pollOnce("local", sessionId);
  const originalAssistant = state.messagesBySession[sessionId]?.[1]!;
  assert.equal(originalAssistant.role, "assistant");
  assert.equal(originalAssistant.streaming, true);

  originalAssistant.streaming = false;
  state.sessions[0]!.status = "idle";
  state.messagesBySession[sessionId]!.push({
    id: "u-opt-unified",
    seq: 99,
    role: "user",
    content: "刚才卡住了，继续",
    timestamp: "10:06",
    createdAt: base + 300_350,
  });

  await poller.pollOnce("local", sessionId);
  const afterCancel = state.messagesBySession[sessionId] ?? [];
  assert.deepEqual(
    afterCancel.map((m) => m.role),
    ["user", "assistant", "user"],
  );
  assert.equal(afterCancel[1], originalAssistant);
  const toolBlocks = (originalAssistant.blocks ?? []).filter(
    (b) => b.kind === "tools",
  );
  assert.equal(toolBlocks.length, 1);
  const tools = toolBlocks[0]!.kind === "tools" ? toolBlocks[0]!.tools : [];
  assert.equal(tools.length, 1);
  assert.equal(tools[0]?.status, "error");
  assert.equal(tools[0]?.outputPreview, "Command canceled");
  assert.equal(afterCancel[2]?.id, "u-opt-unified");

  await poller.pollOnce("local", sessionId);
  const finalList = state.messagesBySession[sessionId] ?? [];
  assert.deepEqual(
    finalList.map((m) => m.role),
    ["user", "assistant", "user", "assistant"],
  );
  const followUps = finalList.filter(
    (m) => m.role === "user" && m.content === "刚才卡住了，继续",
  );
  assert.equal(followUps.length, 1);
  assert.equal(followUps[0]?.renderKey, "u-opt-unified");
  assert.equal(finalList[3]?.content, "收到，继续");

  poller.dispose();
});

test("ACP pending optimistic prompt with repeated text is not bound to an older user message", async () => {
  const state = buildInitialLiveSnapshot();
  const sessionId = "acp-agy-repeat";
  state.activeSessionId = sessionId;
  state.sessions = [makeSession(sessionId, { status: "running" })];

  const base = 1_700_000_600_000;
  let step = 0;
  const poller = createAcpSessionPoller({
    api: makeAcpApi(async () => {
      step += 1;
      if (step === 1) {
        return {
          ok: true,
          data: {
            sessionId,
            protocol: "acp",
            state: "idle",
            lastSeq: 3,
            hasMore: false,
            events: [
              {
                seq: 1,
                sessionId,
                protocol: "acp",
                timestampMs: base,
                kind: "user_message",
                text: "继续",
              },
              {
                seq: 2,
                sessionId,
                protocol: "acp",
                timestampMs: base + 1000,
                kind: "assistant_delta",
                text: "第一次完成",
              },
              {
                seq: 3,
                sessionId,
                protocol: "acp",
                timestampMs: base + 2000,
                kind: "state_change",
                state: "idle",
              },
            ],
          },
        };
      }
      if (step === 2) {
        return {
          ok: true,
          data: {
            sessionId,
            protocol: "acp",
            state: "idle",
            lastSeq: 4,
            hasMore: false,
            events: [
              {
                seq: 4,
                sessionId,
                protocol: "acp",
                timestampMs: base + 3000,
                kind: "state_change",
                state: "idle",
              },
            ],
          },
        };
      }
      return {
        ok: true,
        data: {
          sessionId,
          protocol: "acp",
          state: "idle",
          lastSeq: 7,
          hasMore: false,
          events: [
            {
              seq: 5,
              sessionId,
              protocol: "acp",
              timestampMs: base + 4000,
              kind: "user_message",
              text: "继续",
            },
            {
              seq: 6,
              sessionId,
              protocol: "acp",
              timestampMs: base + 5000,
              kind: "assistant_delta",
              text: "第二次完成",
            },
            {
              seq: 7,
              sessionId,
              protocol: "acp",
              timestampMs: base + 6000,
              kind: "state_change",
              state: "idle",
            },
          ],
        },
      };
    }),
    state,
    emit: () => {},
    now: () => base + 60_000,
  });

  await poller.pollOnce("local", sessionId);
  state.messagesBySession[sessionId]!.push({
    id: "u-opt-repeat",
    seq: 99,
    role: "user",
    content: "继续",
    timestamp: "10:07",
    createdAt: base + 3500,
  });

  // This batch has no new authoritative user_message, so the optimistic bubble
  // must stay pending instead of being matched to Turn 1's identical text.
  await poller.pollOnce("local", sessionId);
  const pendingList = state.messagesBySession[sessionId] ?? [];
  assert.deepEqual(
    pendingList.filter((m) => m.role === "user").map((m) => m.id),
    ["metis-u-acp-agy-repeat-1", "u-opt-repeat"],
  );

  await poller.pollOnce("local", sessionId);
  const finalList = state.messagesBySession[sessionId] ?? [];
  assert.deepEqual(
    finalList.map((m) => m.role),
    ["user", "assistant", "user", "assistant"],
  );
  const users = finalList.filter((m) => m.role === "user");
  assert.equal(users[0]?.id, "metis-u-acp-agy-repeat-1");
  assert.ok(users[1]?.id.startsWith("metis-u-acp-agy-repeat-5"));
  assert.equal(users[1]?.renderKey, "u-opt-repeat");

  poller.dispose();
});

test("ACP duplicate toolCallId from a new turn does not mutate the previous turn's assistant", async () => {
  const state = buildInitialLiveSnapshot();
  const sessionId = "acp-agy-dup-tool";
  state.activeSessionId = sessionId;
  state.sessions = [makeSession(sessionId, { status: "running" })];

  const base = 1_700_000_700_000;
  let step = 0;
  const poller = createAcpSessionPoller({
    api: makeAcpApi(async () => {
      step += 1;
      if (step === 1) {
        return {
          ok: true,
          data: {
            sessionId,
            protocol: "acp",
            state: "idle",
            lastSeq: 4,
            hasMore: false,
            events: [
              {
                seq: 1,
                sessionId,
                protocol: "acp",
                timestampMs: base,
                kind: "user_message",
                text: "第一轮",
              },
              {
                seq: 2,
                sessionId,
                protocol: "acp",
                timestampMs: base + 1000,
                kind: "assistant_delta",
                text: "执行中",
              },
              {
                seq: 3,
                sessionId,
                protocol: "acp",
                timestampMs: base + 2000,
                kind: "tool_call",
                callId: "call_1",
                name: "run_command",
                summary: "first",
                status: "done",
              },
              {
                seq: 4,
                sessionId,
                protocol: "acp",
                timestampMs: base + 3000,
                kind: "state_change",
                state: "idle",
              },
            ],
          },
        };
      }
      return {
        ok: true,
        data: {
          sessionId,
          protocol: "acp",
          state: "idle",
          lastSeq: 8,
          hasMore: false,
          events: [
            {
              seq: 5,
              sessionId,
              protocol: "acp",
              timestampMs: base + 4000,
              kind: "user_message",
              text: "第二轮",
            },
            {
              seq: 6,
              sessionId,
              protocol: "acp",
              timestampMs: base + 5000,
              kind: "assistant_delta",
              text: "再次执行",
            },
            {
              seq: 7,
              sessionId,
              protocol: "acp",
              timestampMs: base + 6000,
              kind: "tool_call",
              callId: "call_1",
              name: "run_command",
              summary: "second",
              status: "running",
            },
            {
              seq: 8,
              sessionId,
              protocol: "acp",
              timestampMs: base + 7000,
              kind: "state_change",
              state: "idle",
            },
          ],
        },
      };
    }),
    state,
    emit: () => {},
    now: () => base + 60_000,
  });

  await poller.pollOnce("local", sessionId);
  await poller.pollOnce("local", sessionId);
  const list = state.messagesBySession[sessionId] ?? [];
  const assistants = list.filter((m) => m.role === "assistant");
  assert.equal(assistants.length, 2);

  const firstTools = (assistants[0]?.blocks ?? []).flatMap((b) =>
    b.kind === "tools" ? b.tools : [],
  );
  const secondTools = (assistants[1]?.blocks ?? []).flatMap((b) =>
    b.kind === "tools" ? b.tools : [],
  );
  assert.equal(firstTools.length, 1);
  assert.equal(firstTools[0]?.summary, "first");
  assert.equal(firstTools[0]?.status, "done");
  assert.equal(secondTools.length, 1);
  assert.equal(secondTools[0]?.summary, "second");
  assert.equal(secondTools[0]?.id, "call_1");

  poller.dispose();
});

test("ACP poller suppresses stale running snapshot while session is aborting", async () => {
  const base = 1_700_000_400_000;
  const state = buildInitialLiveSnapshot();
  state.activeSessionId = "acp-agy-aborting";
  state.sessions = [makeSession("acp-agy-aborting", { status: "idle" })];
  const abortingSessions = new Map<string, number>([
    ["acp-agy-aborting", base + 15_000],
  ]);
  const poller = createAcpSessionPoller({
    api: makeAcpApi(async () => ({
      ok: true,
      data: {
        events: [],
        session: { state: "running", lastSeq: 0 },
      },
    })),
    state,
    emit: () => {},
    now: () => base,
    abortingSessions,
  });

  poller.startPolling("local", "acp-agy-aborting");
  await poller.pollOnce("local", "acp-agy-aborting");

  assert.equal(state.sessions[0]?.status, "idle");
  assert.equal(poller.isPolling?.("acp-agy-aborting"), true);

  poller.dispose();
});

test("ACP subagentTiming reconciles active startedAt and settled elapsedMs without overwriting valid positive elapsedMs", async () => {
  const state = buildInitialLiveSnapshot();
  state.activeSessionId = "acp-agy-sub-1";
  state.sessions = [
    makeSession("acp-agy-sub-1", {
      origin: "subagent",
      parentSessionId: "acp-agy-parent",
      status: "running",
    }),
  ];

  const base = 1_700_000_200_000;
  let step = 0;
  const poller = createAcpSessionPoller({
    api: makeAcpApi(async () => {
      step += 1;
      if (step === 1) {
        // Running subagent with active.since earlier than first chunk
        return {
          ok: true,
          data: {
            sessionId: "acp-agy-sub-1",
            protocol: "acp",
            lastSeq: 1,
            hasMore: false,
            state: "running",
            subagentTiming: {
              settledMs: 0,
              active: { since: base + 1000, through: base + 5000 },
            },
            events: [
              {
                seq: 1,
                sessionId: "acp-agy-sub-1",
                protocol: "acp",
                timestampMs: base + 4000,
                kind: "assistant_delta",
                subagentRole: "child_reply",
                text: "Investigating...",
              },
            ],
          },
        };
      }
      if (step === 2) {
        // Settles with no timestamp on state_change -> elapsedMs filled from subagentTiming.settledMs
        return {
          ok: true,
          data: {
            sessionId: "acp-agy-sub-1",
            protocol: "acp",
            lastSeq: 2,
            hasMore: false,
            state: "idle",
            subagentTiming: {
              settledMs: 7500,
              lastTurnCompleted: true,
            },
            events: [
              {
                seq: 2,
                sessionId: "acp-agy-sub-1",
                protocol: "acp",
                timestampMs: 0,
                kind: "state_change",
                state: "idle",
              },
            ],
          },
        };
      }
      // Step 3: subsequent poll with settledMs=0 must NEVER overwrite valid elapsedMs (7500)
      return {
        ok: true,
        data: {
          sessionId: "acp-agy-sub-1",
          protocol: "acp",
          lastSeq: 2,
          hasMore: false,
          state: "idle",
          subagentTiming: {
            settledMs: 0,
            lastTurnCompleted: true,
          },
          events: [],
        },
      };
    }),
    state,
    emit: () => {},
    now: () => base + 10_000,
  });

  await poller.pollOnce("local", "acp-agy-sub-1");
  const activeMsg = state.messagesBySession["acp-agy-sub-1"]?.[0];
  assert.equal(activeMsg?.startedAt, base + 1000);
  assert.equal(activeMsg?.streaming, true);

  await poller.pollOnce("local", "acp-agy-sub-1");
  assert.equal(activeMsg?.streaming, false);
  assert.equal(activeMsg?.elapsedMs, 7500);

  await poller.pollOnce("local", "acp-agy-sub-1");
  assert.equal(activeMsg?.elapsedMs, 7500);

  poller.dispose();
});

test("ACP live running -> idle sets unread for background session (not active) and file-modifying tool_call bumps diffRevisionByCwd", async () => {
  const state = buildInitialLiveSnapshot();
  state.activeSessionId = "s-active";
  state.sessions = [
    makeSession("acp-codex-bg", { status: "running", cwd: "/work/metis" }),
    makeSession("s-active", { status: "running", cwd: "/work/metis" }),
  ];
  const revKey = diffRevisionKey("local", "/work/metis");

  let step = 0;
  const poller = createAcpSessionPoller({
    api: makeAcpApi(async ({ sessionId }) => {
      if (sessionId === "s-active") {
        return {
          ok: true,
          data: {
            sessionId: "s-active",
            protocol: "acp",
            lastSeq: 1,
            hasMore: false,
            state: "idle",
            events: [
              {
                seq: 1,
                sessionId: "s-active",
                protocol: "acp",
                timestampMs: 5000,
                kind: "state_change",
                state: "idle",
              },
            ],
          },
        };
      }
      step += 1;
      if (step === 1) {
        return {
          ok: true,
          data: {
            sessionId: "acp-codex-bg",
            protocol: "acp",
            lastSeq: 1,
            hasMore: false,
            state: "running",
            events: [
              {
                seq: 1,
                sessionId: "acp-codex-bg",
                protocol: "acp",
                timestampMs: 2000,
                kind: "tool_call",
                callId: "t-read",
                name: "read_file",
                toolKind: "read",
                status: "done",
              },
            ],
          },
        };
      }
      if (step === 2) {
        return {
          ok: true,
          data: {
            sessionId: "acp-codex-bg",
            protocol: "acp",
            lastSeq: 2,
            hasMore: false,
            state: "running",
            events: [
              {
                seq: 2,
                sessionId: "acp-codex-bg",
                protocol: "acp",
                timestampMs: 3000,
                kind: "tool_call",
                callId: "t-edit",
                name: "edit_file",
                toolKind: "edit",
                status: "done",
              },
            ],
          },
        };
      }
      return {
        ok: true,
        data: {
          sessionId: "acp-codex-bg",
          protocol: "acp",
          lastSeq: 3,
          hasMore: false,
          state: "idle",
          events: [
            {
              seq: 3,
              sessionId: "acp-codex-bg",
              protocol: "acp",
              timestampMs: 4000,
              kind: "state_change",
              state: "idle",
            },
          ],
        },
      };
    }),
    state,
    emit: () => {},
    now: () => 4000,
  });

  // Read-only tool does not bump diffRevisionByCwd
  await poller.pollOnce("local", "acp-codex-bg");
  assert.equal(state.diffRevisionByCwd?.[revKey] ?? 0, 0);
  assert.equal(state.sessions[0]?.unread, false);

  // Completed edit tool bumps diffRevisionByCwd
  await poller.pollOnce("local", "acp-codex-bg");
  assert.equal(state.diffRevisionByCwd?.[revKey], 1);

  // Live running -> idle on background session sets unread=true, updates updatedAtMs, and bumps diffRevisionByCwd
  await poller.pollOnce("local", "acp-codex-bg");
  assert.equal(state.sessions[0]?.status, "idle");
  assert.equal(state.sessions[0]?.unread, true);
  assert.equal(state.sessions[0]?.updatedAtMs, 4000);
  assert.equal(state.diffRevisionByCwd?.[revKey], 2);

  // Active session finishing must NOT set unread=true
  await poller.pollOnce("local", "s-active");
  assert.equal(state.sessions[1]?.status, "idle");
  assert.equal(state.sessions[1]?.unread, false);

  poller.dispose();
});

test("ACP cancelled turn settling on a background session does not mark unread", async () => {
  const state = buildInitialLiveSnapshot();
  state.activeSessionId = "s-active";
  state.sessions = [
    makeSession("acp-cancelled-bg", {
      status: "running",
      unread: false,
      updatedAtMs: 1000,
    }),
    makeSession("s-active", { status: "idle", unread: false }),
  ];

  const poller = createAcpSessionPoller({
    api: makeAcpApi(async () => ({
      ok: true,
      data: {
        sessionId: "acp-cancelled-bg",
        protocol: "acp",
        lastSeq: 1,
        hasMore: false,
        state: "idle",
        lastTelemetry: { stopReason: "cancelled" },
        events: [
          {
            seq: 1,
            sessionId: "acp-cancelled-bg",
            protocol: "acp",
            timestampMs: 5000,
            kind: "turn_complete",
            stopReason: "cancelled",
          },
        ],
      },
    })),
    state,
    emit: () => {},
    now: () => 5000,
  });

  await poller.pollOnce("local", "acp-cancelled-bg");
  assert.equal(state.sessions[0]?.status, "idle");
  assert.equal(state.sessions[0]?.unread, false);

  poller.dispose();
});
