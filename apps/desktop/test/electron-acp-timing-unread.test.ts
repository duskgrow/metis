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
