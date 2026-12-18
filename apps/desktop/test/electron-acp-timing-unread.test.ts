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
    acp: {
      enginesList: async () => ({ ok: true, data: {} }),
      engineConnect: async () => ({ ok: true, data: {} }),
      engineDisconnect: async () => ({ ok: true, data: {} }),
      engineCustom: async () => ({ ok: true, data: {} }),
      quota: async () => ({ ok: true, data: {} }),
      sessionsList: async () => ({ ok: true, data: {} }),
      sessionCreate: async () => ({ ok: true, data: {} }),
      sessionEvents: handler,
      sessionPrompt: async () => ({ ok: true, data: {} }),
      sessionConfig: async () => ({ ok: true, data: {} }),
      sessionCancel: async () => ({ ok: true, data: {} }),
      sessionPermission: async () => ({ ok: true, data: {} }),
      sessionClose: async () => ({ ok: true, data: {} }),
    },
  };
}

test("ACP historical replay preserves real env.timestamp, settles streaming across multi-turn + system notice, and never marks unread", async () => {
  const state = buildInitialLiveSnapshot();
  state.activeSessionId = "other-session";
  state.sessions = [makeSession("acp-agy-1", { status: "idle" })];

  const base = 1_700_000_000_000;
  const events = [
    {
      seq: 1,
      timestamp: base + 1000,
      event: { kind: "message_chunk", role: "user", text: "Turn 1 prompt" },
    },
    {
      seq: 2,
      timestamp: base + 1200,
      event: { kind: "message_chunk", role: "assistant", text: "Spawning child..." },
    },
    // Intermediate system notice ("子代理通知") must settle assistant #1 without leaking streaming: true
    {
      seq: 3,
      timestamp: base + 6000,
      event: {
        kind: "session_message",
        role: "system",
        messageId: "sys-1",
        text: "Child completed work",
      },
    },
    {
      seq: 4,
      timestamp: base + 6200,
      event: { kind: "message_chunk", role: "assistant", text: "Summarizing child result." },
    },
    {
      seq: 5,
      timestamp: base + 9000,
      event: { kind: "state_update", state: "idle" },
    },
    {
      seq: 6,
      timestamp: base + 20_000,
      event: { kind: "message_chunk", role: "user", text: "Turn 2 prompt" },
    },
    {
      seq: 7,
      timestamp: base + 20_500,
      event: { kind: "message_chunk", role: "assistant", text: "Turn 2 answer" },
    },
    {
      seq: 8,
      timestamp: base + 24_000,
      event: { kind: "state_update", state: "idle" },
    },
  ];

  const poller = createAcpSessionPoller({
    api: makeAcpApi(async () => ({
      ok: true,
      data: {
        events,
        session: { state: "idle", lastSeq: 8 },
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
            events: [
              {
                seq: 3,
                timestamp: base + 5000,
                event: { kind: "message_chunk", role: "user", text: "Turn 2" },
              },
              {
                seq: 4,
                timestamp: base + 5200,
                event: { kind: "message_chunk", role: "assistant", text: "Turn 2 answer" },
              },
            ],
            session: { state: "running", lastSeq: 4 },
          },
        };
      }
      // Step 2: server resetRequired full replay
      return {
        ok: true,
        data: {
          resetRequired: true,
          events: [
            {
              seq: 1,
              timestamp: base,
              event: { kind: "message_chunk", role: "user", text: "Turn 1" },
            },
            {
              seq: 2,
              timestamp: base + 100,
              event: { kind: "message_chunk", role: "assistant", text: "Turn 1 reply" },
            },
            {
              seq: 3,
              timestamp: base + 5000,
              event: { kind: "message_chunk", role: "user", text: "Turn 2" },
            },
            {
              seq: 4,
              timestamp: base + 5200,
              event: { kind: "message_chunk", role: "assistant", text: "Turn 2 answer" },
            },
            {
              seq: 5,
              timestamp: base + 8000,
              event: { kind: "state_update", state: "idle" },
            },
          ],
          session: { state: "idle", lastSeq: 5 },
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
            events: [
              {
                seq: 1,
                timestamp: base + 4000,
                event: {
                  kind: "session_message",
                  role: "child_reply",
                  text: "Investigating...",
                },
              },
            ],
            session: {
              state: "running",
              origin: "subagent",
              lastSeq: 1,
              subagentTiming: {
                settledMs: 0,
                active: { since: base + 1000, through: base + 5000 },
              },
            },
          },
        };
      }
      if (step === 2) {
        // Settles with no timestamp on state_update -> elapsedMs filled from subagentTiming.settledMs
        return {
          ok: true,
          data: {
            events: [
              {
                seq: 2,
                event: { kind: "state_update", state: "idle" },
              },
            ],
            session: {
              state: "idle",
              origin: "subagent",
              lastSeq: 2,
              subagentTiming: {
                settledMs: 7500,
                lastTurnCompleted: true,
              },
            },
          },
        };
      }
      // Step 3: subsequent poll with settledMs=0 must NEVER overwrite valid elapsedMs (7500)
      return {
        ok: true,
        data: {
          events: [],
          session: {
            state: "idle",
            origin: "subagent",
            lastSeq: 2,
            subagentTiming: {
              settledMs: 0,
              lastTurnCompleted: true,
            },
          },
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
            events: [
              {
                seq: 1,
                timestamp: 5000,
                event: { kind: "state_update", state: "idle" },
              },
            ],
            session: { state: "idle", lastSeq: 1 },
          },
        };
      }
      step += 1;
      if (step === 1) {
        return {
          ok: true,
          data: {
            events: [
              {
                seq: 1,
                timestamp: 2000,
                event: {
                  kind: "tool_call",
                  tool: {
                    toolCallId: "t-read",
                    name: "read_file",
                    kind: "read",
                    status: "completed",
                  },
                },
              },
            ],
            session: { state: "running", lastSeq: 1 },
          },
        };
      }
      if (step === 2) {
        return {
          ok: true,
          data: {
            events: [
              {
                seq: 2,
                timestamp: 3000,
                event: {
                  kind: "tool_call",
                  tool: {
                    toolCallId: "t-edit",
                    name: "edit_file",
                    kind: "edit",
                    status: "completed",
                  },
                },
              },
            ],
            session: { state: "running", lastSeq: 2 },
          },
        };
      }
      return {
        ok: true,
        data: {
          events: [
            {
              seq: 3,
              timestamp: 4000,
              event: { kind: "state_update", state: "idle" },
            },
          ],
          session: { state: "idle", lastSeq: 3 },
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
        events: [
          {
            seq: 1,
            timestamp: 5000,
            event: {
              kind: "state_update",
              state: "idle",
              stopReason: "cancelled",
            },
          },
        ],
        session: {
          state: "idle",
          lastSeq: 1,
          lastTelemetry: { stopReason: "cancelled" },
        },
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
