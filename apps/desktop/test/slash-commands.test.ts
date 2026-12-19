import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import type { SlashCommandDescriptor } from "@metis/protocol/runtime";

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

const { normalizeChatHistory } = await import(
  "../renderer/bridge/dsh-event-normalizers.ts"
);
const { createAcpSessionPoller } = await import(
  "../renderer/bridge/electron-acp.ts"
);
const { createElectronBridge } = await import(
  "../renderer/bridge/electron-bridge.ts"
);
const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { createElectronSessionActions } = await import(
  "../renderer/bridge/electron-session-actions.ts"
);
const { applyElectronStreamBatch, mergeSnapshotMessages } = await import(
  "../renderer/bridge/electron-stream.ts"
);
const { createMockBridge } = await import("../renderer/bridge/mock-bridge.ts");
const {
  commandReceiptsMatch,
  detectComposerTriggerToken,
  FALLBACK_METIS_PLATFORM_COMMANDS,
  filterSlashCommands,
  parseModelCommandArgs,
  slashCommandCacheKeyForSession,
  upsertCommandReceiptMessage,
} = await import("../renderer/bridge/slash-commands.ts");

const noopHooks = {
  onCoordinator: () => {},
  onHydrateNode: () => {},
  onRefreshModelsAndSettings: () => {},
};

function makeHost(id = "local", name = "本机") {
  return {
    id,
    name,
    isLocal: true,
    status: "online" as const,
    lifecycle: "active" as const,
    endpoint: "local",
    projects: ["metis"],
    workspaceEntries: [
      { id: "ws-1", project: "metis", cwd: "/repo/metis", pathExists: true },
    ],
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
    workspaceId: "ws-1",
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

const SAMPLE_CATALOG: readonly SlashCommandDescriptor[] = [
  ...FALLBACK_METIS_PLATFORM_COMMANDS,
  {
    name: "goal",
    description: "设置当前任务目标",
    source: "engine",
    aliases: ["目标"],
    inputHint: "<目标>",
    executionKind: "action",
  },
  {
    name: "review:pr",
    description: "Review pull request diff carefully",
    source: "skill",
    inputHint: "[--strict]",
    executionKind: "prompt",
  },
  {
    name: "summarize",
    description: "总结附带的上下文片段",
    source: "engine",
    acceptsAttachments: true,
    executionKind: "prompt",
  },
];

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

test("electron-bridge dynamically fetches, caches, guards out-of-order responses, and falls back silently on old nodes", async () => {
  const listCalls: Array<Record<string, unknown>> = [];
  let resolveFirst!: (val: unknown) => void;
  let s1CallCount = 0;
  let shouldFailCommands = false;

  const api = {
    workbench: {
      snapshot: async () => ({
        ok: true,
        data: {
          deviceId: "dev-1",
          publicKeyPem: "pk",
          hubConnected: false,
          nodes: [
            {
              id: "local",
              name: "本机",
              kind: "local-private",
              status: "online",
            },
          ],
        },
      }),
    },
    config: { get: async () => ({ ok: true, data: {} }) },
    view: { getZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }) },
    workspaces: {
      list: async () => ({
        ok: true,
        data: {
          items: [
            {
              workspaceId: "ws-1",
              title: "metis",
              path: "/repo/metis",
              sessionIds: ["s-1", "s-2"],
            },
          ],
        },
      }),
    },
    sessions: {
      list: async () => ({
        ok: true,
        data: {
          items: [
            { sessionId: "s-1", cwd: "/repo/metis", title: "S1" },
            { sessionId: "s-2", cwd: "/repo/metis", title: "S2" },
          ],
        },
      }),
      follow: async () => ({ ok: true, data: {} }),
      unfollow: async () => ({ ok: true, data: {} }),
    },
    chat: {
      history: async () => ({ ok: true, data: { records: [] } }),
    },
    models: {
      list: async () => ({ ok: true, data: { models: [] } }),
      listConfigurable: async () => ({ ok: true, data: [] }),
    },
    settings: { describe: async () => ({ ok: true, data: [] }) },
    mcp: { status: async () => ({ ok: true, data: [] }) },
    acp: {
      enginesList: async () => ({ ok: true, data: { engines: [] } }),
    },
    runtime: {
      engines: async () => ({ ok: true, data: { engines: [] } }),
      sessions: async () => ({
        ok: true,
        data: {
          sessions: [
            {
              sessionId: "s-1",
              engineId: "dsh",
              protocol: "dsh",
              cwd: "/repo/metis",
              title: "S1",
              state: "idle",
              archived: false,
              capabilities: {},
            },
            {
              sessionId: "s-2",
              engineId: "dsh",
              protocol: "dsh",
              cwd: "/repo/metis",
              title: "S2",
              state: "idle",
              archived: false,
              capabilities: {},
            },
            {
              sessionId: "acp-agy-1",
              engineId: "acp:agy",
              protocol: "acp",
              cwd: "/repo/metis",
              state: "idle",
              archived: false,
              availableCommands: [
                {
                  name: "review",
                  description: "Review changes",
                  source: "engine",
                  inputHint: "[path]",
                  executionKind: "prompt",
                },
                {
                  name: "skill:doc-maintenance",
                  description: "Doc maintenance skill",
                  source: "skill",
                  executionKind: "prompt",
                },
              ],
              capabilities: {},
            },
          ],
        },
      }),
    },
    commands: {
      list: async (req: Record<string, unknown>) => {
        listCalls.push(req);
        if (shouldFailCommands) {
          return { ok: false, code: "UNSUPPORTED", error: "HTTP 404 Not Found" };
        }
        if (req.sessionId === "s-1") {
          s1CallCount += 1;
          if (s1CallCount === 1) {
            return await new Promise((resolve) => {
              resolveFirst = resolve;
            });
          }
          return {
            ok: true,
            data: {
              commands: [
                ...FALLBACK_METIS_PLATFORM_COMMANDS,
                {
                  name: "fresh-cmd",
                  description: "Fresh",
                  source: "engine",
                  executionKind: "action",
                },
              ],
            },
          };
        }
        if (req.sessionId === "acp-agy-1") {
          return {
            ok: true,
            data: {
              commands: [
                ...FALLBACK_METIS_PLATFORM_COMMANDS,
                {
                  name: "review",
                  description: "Review changes",
                  source: "engine",
                  inputHint: "[path]",
                  executionKind: "prompt",
                },
                {
                  name: "skill:doc-maintenance",
                  description: "Doc maintenance skill",
                  source: "skill",
                  executionKind: "prompt",
                },
              ],
            },
          };
        }
        return {
          ok: true,
          data: {
            commands: SAMPLE_CATALOG,
          },
        };
      },
    },
  };

  const bridge = createElectronBridge(api as never);
  await flushMicrotasks();

  // ACP session availableCommands were hydrated immediately into commandsBySessionKey
  const snap0 = await bridge.getSnapshot();
  assert.ok(
    snap0.commandsBySessionKey?.["acp-agy-1"]?.some((c) => c.name === "review"),
  );
  assert.equal(
    snap0.commandsBySessionKey?.["acp-agy-1"]?.find(
      (c) => c.name === "skill:doc-maintenance",
    )?.source,
    "skill",
  );

  // Trigger concurrent requests for s-1: first is slow, second finishes first
  const p1 = bridge.selectSession("s-1");
  await flushMicrotasks(2);
  const p2 = bridge.selectSession("s-1");
  await p2;
  // Now resolve the stale first response with an older command list
  resolveFirst({
    ok: true,
    data: {
      commands: [
        { name: "stale-cmd", description: "Stale", source: "engine", executionKind: "action" },
      ],
    },
  });
  await p1;
  await flushMicrotasks();

  const snapAfterRace = await bridge.getSnapshot();
  assert.ok(
    snapAfterRace.commandsBySessionKey?.["s-1"]?.some(
      (c) => c.name === "fresh-cmd",
    ),
  );
  assert.equal(
    snapAfterRace.commandsBySessionKey?.["s-1"]?.some(
      (c) => c.name === "stale-cmd",
    ),
    false,
  );

  // Old node returning 404 falls back silently to platform commands without global lastError
  shouldFailCommands = true;
  await bridge.selectSession("s-2");
  await flushMicrotasks();
  const snapFallback = await bridge.getSnapshot();
  assert.equal(snapFallback.lastError, null);
  assert.deepEqual(
    snapFallback.commandsBySessionKey?.["s-2"]?.map((c) => c.name),
    ["plan", "permission", "compact", "status", "model", "artifact"],
  );
});

test("ACP session poller syncs availableCommands updates from session summary and available_commands events", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()] as never;
  state.sessions = [
    makeSession("acp-agy-1", { provider: "acp:agy", engineLabel: "agy" }),
  ];

  const changedSessions: string[] = [];
  let pollPayload: unknown = {
    sessionId: "acp-agy-1",
    protocol: "acp",
    lastSeq: 1,
    hasMore: false,
    state: "idle",
    events: [
      {
        seq: 1,
        sessionId: "acp-agy-1",
        protocol: "acp",
        timestampMs: 1000,
        kind: "available_commands",
        commands: [
          {
            name: "skill:grill-me",
            description: "Design interview skill",
            source: "skill",
            executionKind: "prompt",
          },
        ],
      },
    ],
    availableCommands: [
      {
        name: "skill:grill-me",
        description: "Design interview skill",
        source: "skill",
        executionKind: "prompt",
      },
    ],
  };

  const poller = createAcpSessionPoller({
    api: {
      runtime: {
        engines: async () => ({ ok: true, data: { engines: [] } }),
        sessionEvents: async () => ({ ok: true, data: pollPayload }),
      },
    } as never,
    state,
    emit: () => {},
    onCommandsChanged: (_nodeId, sid) => changedSessions.push(sid),
  });

  await poller.pollOnce("local", "acp-agy-1");
  assert.ok(
    state.commandsBySessionKey?.["acp-agy-1"]?.some(
      (c) => c.name === "skill:grill-me" && c.source === "skill",
    ),
  );
  assert.deepEqual(changedSessions, ["acp-agy-1"]);
  poller.dispose();
});

test("electron-session-actions executes DSH/ACP slash commands across all outcomes, attachments, and statePatch", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()] as never;
  state.sessions = [
    makeSession("s-dsh-1", { permissionPreset: "default" }),
    makeSession("acp-agy-1", {
      provider: "acp:agy",
      engineLabel: "agy",
      permissionPreset: "default",
    }),
  ];
  state.commandsBySessionKey = {
    "s-dsh-1": SAMPLE_CATALOG,
    "acp-agy-1": SAMPLE_CATALOG,
  };

  const execCalls: Array<Record<string, unknown>> = [];
  const followed: string[] = [];
  const polled: string[] = [];
  let nextResult: unknown = {
    outcome: "executed",
    commandName: "plan",
    message: "已切入计划模式（plan）",
    statePatch: { permissionMode: "plan" },
  };

  const actions = createElectronSessionActions({
    api: {
      commands: {
        execute: async (req: Record<string, unknown>) => {
          execCalls.push(req);
          return { ok: true, data: nextResult };
        },
      },
    } as never,
    state,
    emit: () => {},
    recordError: (res, fallback) => {
      state.lastError = res?.error ?? fallback;
    },
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async (_nodeId, sid) => {
      followed.push(sid);
    },
    hydrateAndSync: async () => {},
    acpPoller: {
      startPolling: (_nodeId, sid) => polled.push(sid),
      stopPolling: () => {},
      pollOnce: async () => {},
      resolvePermissionOptionId: () => undefined,
      dispose: () => {},
    },
  });

  // 1. outcome === "executed": syncs permissionMode, appends receipt, stays idle
  const r1 = await actions.sendMessage("s-dsh-1", "/plan");
  assert.deepEqual(r1, { ok: true });
  assert.equal(state.sessions[0]?.permissionPreset, "plan");
  assert.equal(state.sessions[0]?.status, "idle");
  assert.equal(state.messagesBySession["s-dsh-1"]?.at(-1)?.receipt?.kind, "command");
  assert.equal(
    state.messagesBySession["s-dsh-1"]?.at(-1)?.receipt?.detail,
    "已切入计划模式（plan）",
  );

  // 2. outcome === "dispatched" on DSH: appends user msg, marks running, calls followActive
  nextResult = {
    outcome: "dispatched",
    commandName: "plan",
    message: "已切入计划模式并发送规划提示词",
    statePatch: { permissionMode: "plan" },
  };
  const r2 = await actions.sendMessage("s-dsh-1", "/plan 设计缓存层", {
    attachments: [
      {
        id: "att-1",
        kind: "file",
        label: "src/cache.ts",
        filePath: "src/cache.ts",
      },
    ],
  });
  assert.deepEqual(r2, { ok: true });
  assert.equal(state.sessions[0]?.status, "running");
  assert.deepEqual(followed, ["s-dsh-1"]);
  assert.match(String(execCalls.at(-1)?.line), /^\/plan .*src\/cache\.ts/s);

  // 3. outcome === "dispatched" on ACP: starts ACP poller
  nextResult = {
    outcome: "dispatched",
    commandName: "review:pr",
    message: "已派发命令 /review:pr",
  };
  const r3 = await actions.sendMessage("acp-agy-1", "/review:pr --strict");
  assert.deepEqual(r3, { ok: true });
  assert.equal(state.sessions[1]?.status, "running");
  assert.deepEqual(polled, ["acp-agy-1"]);

  // 4. Attachments rejected on /compact, /permission, and /plan without prompt
  const att = [
    { id: "att-2", kind: "paste" as const, label: "片段", content: "hello" },
  ];
  const rCompactAtt = await actions.sendMessage("s-dsh-1", "/compact", {
    attachments: att,
  });
  assert.equal(rCompactAtt?.ok, false);
  assert.match(rCompactAtt?.error ?? "", /不支持附带上下文附件/);

  const rPlanOffAtt = await actions.sendMessage("s-dsh-1", "/plan off", {
    attachments: att,
  });
  assert.equal(rPlanOffAtt?.ok, false);
  assert.match(rPlanOffAtt?.error ?? "", /不支持附带上下文附件/);

  // 5. Attachments allowed on commands declaring acceptsAttachments: true
  nextResult = { outcome: "dispatched", commandName: "summarize" };
  const rSumAtt = await actions.sendMessage("s-dsh-1", "/summarize 请概括", {
    attachments: att,
  });
  assert.deepEqual(rSumAtt, { ok: true });
  assert.match(String(execCalls.at(-1)?.line), /^\/summarize /);

  // 6. outcome === "unmatched" & "error" preserve idle state and surface error to state.lastError
  state.sessions[1]!.status = "idle";
  nextResult = {
    outcome: "unmatched",
    message: "未找到命令 /nonexistent",
  };
  const rUnmatched = await actions.sendMessage("acp-agy-1", "/nonexistent");
  assert.deepEqual(rUnmatched, { ok: false, error: "未找到命令 /nonexistent" });
  assert.equal(state.sessions[1]?.status, "idle");
  assert.equal(state.lastError, "未找到命令 /nonexistent");

  nextResult = {
    outcome: "error",
    commandName: "compact",
    message: "当前引擎会话暂不支持 /compact 上下文压缩",
  };
  const rCompactErr = await actions.sendMessage("acp-agy-1", "/compact");
  assert.equal(rCompactErr?.ok, false);
  assert.equal(state.lastError, "当前引擎会话暂不支持 /compact 上下文压缩");
});

test("draft state handles /plan & /permission locally, rejects unknown commands without creating sessions, and materializes for prompt/engine commands", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()] as never;
  state.modelCatalogByNode["local"] = [
    {
      id: "deepseek-chat",
      provider: "deepseek",
      providerName: "DeepSeek",
      displayName: "DeepSeek Chat",
      supportsTools: true,
      supportsVision: false,
      reasoning: { kind: "none" },
      configured: true,
    },
  ];

  const createdSessions: unknown[] = [];
  const executedCommands: Array<Record<string, unknown>> = [];
  const listCalls: Array<Record<string, unknown>> = [];

  const actions = createElectronSessionActions({
    api: {
      sessions: {
        create: async (req: unknown) => {
          createdSessions.push(req);
          return { ok: true, data: { sessionId: "real-s-1" } };
        },
        setPermission: async () => ({ ok: true, data: {} }),
      },
      models: {
        select: async () => ({ ok: true, data: {} }),
      },
      commands: {
        list: async (req: Record<string, unknown>) => {
          listCalls.push(req);
          return { ok: true, data: { commands: SAMPLE_CATALOG } };
        },
        execute: async (req: Record<string, unknown>) => {
          executedCommands.push(req);
          return {
            outcome: "dispatched",
            commandName: "plan",
            statePatch: { permissionMode: "plan" },
          } as never;
        },
      },
    } as never,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    resolveWorkspaceInfo: () => ({
      id: "ws-1",
      title: "metis",
      path: "/repo/metis",
    }),
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });

  // Override api.commands.execute to return proper IpcResult envelope
  (actions as unknown as Record<string, unknown>);
  const draft = await actions.createSession("local", "metis");
  assert.ok(draft);

  // 1. Unknown command in draft fetches commands.list and rejects WITHOUT creating a session
  const badRes = await actions.sendMessage(draft!.id, "/typo-cmd");
  assert.equal(badRes?.ok, false);
  assert.match(badRes?.error ?? "", /未找到命令 \/typo-cmd/);
  assert.equal(createdSessions.length, 0);
  assert.equal(state.draftSession?.id, draft!.id);
  assert.equal(listCalls.length, 1);

  // 2. /plan and /plan off toggle draft.permissionPreset locally without materializing
  const planOn = await actions.sendMessage(draft!.id, "/plan");
  assert.deepEqual(planOn, { ok: true });
  assert.equal(state.draftSession?.permissionPreset, "plan");
  assert.equal(createdSessions.length, 0);
  assert.equal(
    state.messagesBySession[draft!.id]?.at(-1)?.receipt?.title,
    "/plan",
  );

  const planOff = await actions.sendMessage(draft!.id, "/计划 退出");
  assert.deepEqual(planOff, { ok: true });
  assert.equal(state.draftSession?.permissionPreset, "default");
  assert.equal(createdSessions.length, 0);

  // 3. /permission inspects, validates, and updates draft.permissionPreset locally
  const permInspect = await actions.sendMessage(draft!.id, "/permission");
  assert.deepEqual(permInspect, { ok: true });
  assert.match(
    state.messagesBySession[draft!.id]?.at(-1)?.receipt?.detail ?? "",
    /当前权限模式：default/,
  );

  const permInvalid = await actions.sendMessage(draft!.id, "/permission nope");
  assert.equal(permInvalid?.ok, false);
  assert.equal(createdSessions.length, 0);

  const permCn = await actions.sendMessage(draft!.id, "/权限 自动编辑");
  assert.deepEqual(permCn, { ok: true });
  assert.equal(state.draftSession?.permissionPreset, "auto-edit");
  assert.equal(createdSessions.length, 0);

  // 4. /plan <prompt> materializes the draft first and then executes via api.commands.execute
  const actions2 = createElectronSessionActions({
    api: {
      sessions: {
        create: async (req: unknown) => {
          createdSessions.push(req);
          return { ok: true, data: { sessionId: "real-s-2" } };
        },
        setPermission: async () => ({ ok: true, data: {} }),
      },
      models: { select: async () => ({ ok: true, data: {} }) },
      commands: {
        list: async () => ({ ok: true, data: { commands: SAMPLE_CATALOG } }),
        execute: async (req: Record<string, unknown>) => {
          executedCommands.push(req);
          return {
            ok: true,
            data: {
              outcome: "dispatched",
              commandName: "plan",
              message: "已切入计划模式并发送规划提示词",
              statePatch: { permissionMode: "plan" },
            },
          };
        },
      },
    } as never,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    resolveWorkspaceInfo: () => ({
      id: "ws-1",
      title: "metis",
      path: "/repo/metis",
    }),
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });

  const planPrompt = await actions2.sendMessage(
    draft!.id,
    "/plan 设计新的命令系统",
  );
  assert.deepEqual(planPrompt, { ok: true });
  assert.equal(createdSessions.length, 1);
  assert.equal(state.draftSession, null);
  assert.equal(state.activeSessionId, "real-s-2");
  assert.deepEqual(executedCommands, [
    {
      nodeId: "local",
      sessionId: "real-s-2",
      line: "/plan 设计新的命令系统",
    },
  ]);
  assert.equal(
    state.sessions.find((s) => s.id === "real-s-2")?.permissionPreset,
    "plan",
  );
  assert.equal(
    state.sessions.find((s) => s.id === "real-s-2")?.status,
    "running",
  );
});

test("dsh-event-normalizers and electron-stream normalize paired command/run + command/done and deduplicate optimistic receipts", () => {
  // 1. History replay: paired success, paired error, and standalone command/done
  const history = normalizeChatHistory(
    {
      records: [
        {
          seq: 1,
          time: 1_700_000_001_000,
          event: {
            type: "command/run",
            data: { commandId: "c-1", name: "compact", args: "" },
          },
        },
        {
          seq: 2,
          time: 1_700_000_002_000,
          event: {
            type: "command/done",
            data: {
              commandId: "c-1",
              kind: "success",
              text: "Compacted 18 messages into summary",
            },
          },
        },
        {
          seq: 3,
          time: 1_700_000_003_000,
          event: {
            type: "command/run",
            data: { commandId: "c-2", name: "goal", args: "ship v1" },
          },
        },
        {
          seq: 4,
          time: 1_700_000_004_000,
          event: {
            type: "command/done",
            data: {
              commandId: "c-2",
              kind: "error",
              text: "Goal update rejected",
            },
          },
        },
        {
          seq: 5,
          time: 1_700_000_005_000,
          event: {
            type: "command/done",
            data: {
              commandId: "c-3",
              kind: "success",
              text: "Standalone done",
            },
          },
        },
      ],
    },
    makeSession("s-1").telemetry,
  );

  assert.equal(history.length, 3);
  assert.equal(history[0]?.id, "cmd-c-1");
  assert.equal(history[0]?.receipt?.kind, "command");
  assert.equal(history[0]?.receipt?.title, "/compact");
  assert.equal(history[0]?.receipt?.status, "success");
  assert.equal(history[0]?.receipt?.detail, "Compacted 18 messages into summary");

  assert.equal(history[1]?.id, "cmd-c-2");
  assert.equal(history[1]?.receipt?.title, "/goal");
  assert.equal(history[1]?.receipt?.status, "error");
  assert.equal(history[1]?.receipt?.detail, "Goal update rejected");

  assert.equal(history[2]?.id, "cmd-c-3");
  assert.equal(history[2]?.receipt?.title, "命令执行");
  assert.equal(history[2]?.receipt?.detail, "Standalone done");

  // 2. Live stream deduplication: local optimistic receipt arrives BEFORE DSH command/run + command/done
  const state = buildInitialLiveSnapshot();
  state.sessions = [makeSession("s-1")];
  const now = 1_700_000_010_000;
  state.messagesBySession["s-1"] = [
    {
      id: "cmd-opt-1",
      seq: 1,
      role: "assistant",
      content: "已切入计划模式（plan）",
      timestamp: "10:00",
      createdAt: now,
      receipt: {
        kind: "command",
        decision: "success",
        status: "success",
        title: "/plan",
        commandName: "plan",
        detail: "已切入计划模式（plan）",
        hostLabel: "本机",
      },
    },
  ];

  applyElectronStreamBatch(
    {
      seq: 10,
      flushedAt: now + 500,
      events: [
        {
          type: "session.event",
          nodeId: "local",
          sessionId: "s-1",
          timestamp: now + 400,
          payload: {
            seq: 2,
            time: now + 400,
            event: {
              type: "command/run",
              data: { commandId: "c-plan", name: "permission", args: "plan" },
            },
          },
        },
        {
          type: "session.event",
          nodeId: "local",
          sessionId: "s-1",
          timestamp: now + 500,
          payload: {
            seq: 3,
            time: now + 500,
            event: {
              type: "command/done",
              data: {
                commandId: "c-plan",
                kind: "success",
                text: "permission preset set to plan",
              },
            },
          },
        },
      ],
    },
    state,
    noopHooks,
  );

  // Deduplicated into a single receipt with authoritative id & preserved renderKey
  assert.equal(state.messagesBySession["s-1"]?.length, 1);
  assert.equal(state.messagesBySession["s-1"]?.[0]?.id, "cmd-c-plan");
  assert.equal(state.messagesBySession["s-1"]?.[0]?.renderKey, "cmd-opt-1");
  assert.equal(state.messagesBySession["s-1"]?.[0]?.receipt?.title, "/plan");

  // 3. Reverse order: authoritative command/done arrives BEFORE local optimistic receipt
  const list2 = [...history.slice(0, 1)];
  upsertCommandReceiptMessage(list2, {
    id: "cmd-opt-2",
    seq: 99,
    role: "assistant",
    content: "Compacted",
    timestamp: "10:01",
    createdAt: 1_700_000_002_500,
    receipt: {
      kind: "command",
      decision: "success",
      status: "success",
      title: "/compact",
      commandName: "compact",
      detail: "Compacted",
      hostLabel: "本机",
    },
  });
  assert.equal(list2.length, 1);
  assert.equal(list2[0]?.id, "cmd-c-1");

  // 4. Snapshot merge deduplicates trailing optimistic command receipt
  const merged = mergeSnapshotMessages(
    [
      {
        id: "cmd-opt-snap",
        seq: 1,
        role: "assistant",
        content: "Compacted",
        timestamp: "10:00",
        createdAt: 1_700_000_002_200,
        receipt: {
          kind: "command",
          decision: "success",
          status: "success",
          title: "/compact",
          commandName: "compact",
          detail: "Compacted",
          hostLabel: "本机",
        },
      },
    ],
    [history[0]!],
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0]?.id, "cmd-c-1");
  assert.equal(merged[0]?.renderKey, "cmd-opt-snap");
});

test("FloatingComposer slash trigger and filtering rules prevent mid-sentence/path false positives and support colons & Chinese aliases", () => {
  // Leading `/` triggers
  assert.deepEqual(detectComposerTriggerToken("/"), {
    kind: "slash",
    token: "/",
    query: "",
    start: 0,
  });
  assert.deepEqual(detectComposerTriggerToken("  /pl"), {
    kind: "slash",
    token: "/pl",
    query: "pl",
    start: 2,
  });
  assert.deepEqual(detectComposerTriggerToken("/review:pr"), {
    kind: "slash",
    token: "/review:pr",
    query: "review:pr",
    start: 0,
  });
  assert.deepEqual(detectComposerTriggerToken("/计划"), {
    kind: "slash",
    token: "/计划",
    query: "计划",
    start: 0,
  });

  // Paths, comments, and mid-sentence `/` do NOT trigger
  assert.equal(detectComposerTriggerToken("/usr/bin"), null);
  assert.equal(detectComposerTriggerToken("// comment"), null);
  assert.equal(detectComposerTriggerToken("请查看 /usr/bin"), null);
  assert.equal(detectComposerTriggerToken("请帮我执行 /plan"), null);
  assert.equal(detectComposerTriggerToken("/plan 已输入参数"), null);

  // `@` still triggers at start or after whitespace, including after `/plan `
  assert.deepEqual(detectComposerTriggerToken("@src/App"), {
    kind: "file",
    token: "@src/App",
    query: "src/App",
    start: 0,
  });
  assert.deepEqual(detectComposerTriggerToken("/plan 检查 @src/App.tsx"), {
    kind: "file",
    token: "@src/App.tsx",
    query: "src/App.tsx",
    start: 9,
  });

  // Filtering matches name, colon-namespaced name, Chinese aliases, and description (case-insensitive)
  assert.deepEqual(
    filterSlashCommands(SAMPLE_CATALOG, "计划").map((c) => c.name),
    ["plan"],
  );
  assert.deepEqual(
    filterSlashCommands(SAMPLE_CATALOG, "review:").map((c) => c.name),
    ["review:pr"],
  );
  assert.deepEqual(
    filterSlashCommands(SAMPLE_CATALOG, "PULL REQUEST").map((c) => c.name),
    ["review:pr"],
  );
  assert.deepEqual(
    filterSlashCommands(SAMPLE_CATALOG, "目标").map((c) => c.name),
    ["goal"],
  );
});

test("mock-bridge exposes commandsBySessionKey and executes slash commands in draft and active sessions", async () => {
  const bridge = createMockBridge("normal");
  const snap0 = await bridge.getSnapshot();
  const active = snap0.sessions.find((s) => s.id === snap0.activeSessionId);
  assert.ok(active);
  assert.ok(
    snap0.commandsBySessionKey?.[
      slashCommandCacheKeyForSession(active!, snap0.activeProvider)
    ]?.some((c) => c.name === "plan"),
  );

  // Active session /plan toggles permission mode and adds receipt
  const resPlan = await bridge.sendMessage(active!.id, "/plan");
  assert.deepEqual(resPlan, { ok: true });
  const snap1 = await bridge.getSnapshot();
  assert.equal(
    snap1.sessions.find((s) => s.id === active!.id)?.permissionPreset,
    "plan",
  );
  assert.equal(
    snap1.messagesBySession[active!.id]?.at(-1)?.receipt?.kind,
    "command",
  );

  // Unknown command in draft returns error without materializing
  const draft = await bridge.createSession("local", "metis");
  assert.ok(draft);
  const badDraft = await bridge.sendMessage(draft!.id, "/not-real");
  assert.equal(badDraft?.ok, false);
  const snap2 = await bridge.getSnapshot();
  assert.equal(snap2.draftSession?.id, draft!.id);

  // Draft /permission auto-edit updates locally without materializing
  const permDraft = await bridge.sendMessage(draft!.id, "/permission auto-edit");
  assert.deepEqual(permDraft, { ok: true });
  const snap3 = await bridge.getSnapshot();
  assert.equal(snap3.draftSession?.permissionPreset, "auto-edit");

  // Draft /compact rejects locally without materializing
  const compactDraft = await bridge.sendMessage(draft!.id, "/compact");
  assert.equal(compactDraft?.ok, false);
  const snap4 = await bridge.getSnapshot();
  assert.equal(snap4.draftSession?.id, draft!.id);
});

test("subagent sessions reject slash commands, draft /compact & concurrent draft submits stay safe, and receipt status mismatch is preserved", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()] as never;
  state.modelCatalogByNode["local"] = [
    {
      id: "deepseek-chat",
      provider: "deepseek",
      providerName: "DeepSeek",
      displayName: "DeepSeek Chat",
      supportsTools: true,
      supportsVision: false,
      reasoning: { kind: "none" },
      configured: true,
    },
  ];
  state.sessions = [
    makeSession("sub-one-shot", {
      origin: "subagent",
      subagentMode: "one-shot",
      parentSessionId: "s-parent",
    }),
    makeSession("sub-cont", {
      origin: "subagent",
      subagentMode: "continuable",
      parentSessionId: "s-parent",
    }),
  ];

  let executeCalls = 0;
  let createCalls = 0;
  const followed: string[] = [];
  let resolveList!: (v: unknown) => void;

  const actions = createElectronSessionActions({
    api: {
      sessions: {
        create: async () => {
          createCalls += 1;
          return { ok: true, data: { sessionId: `real-s-${createCalls}` } };
        },
        setPermission: async () => ({ ok: true, data: {} }),
      },
      models: { select: async () => ({ ok: true, data: {} }) },
      commands: {
        list: async () =>
          await new Promise((resolve) => {
            resolveList = resolve;
          }),
        execute: async () => {
          executeCalls += 1;
          return {
            ok: true,
            data: { outcome: "executed", commandName: "goal", message: "Goal set" },
          };
        },
      },
    } as never,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async (_nodeId, sid) => {
      followed.push(sid);
    },
    hydrateAndSync: async () => {},
  });

  // 1. Both one-shot and continuable subagents reject slash commands without calling execute
  const subOneShotRes = await actions.sendMessage("sub-one-shot", "/plan");
  assert.equal(subOneShotRes?.ok, false);
  const subContRes = await actions.sendMessage("sub-cont", "/plan");
  assert.equal(subContRes?.ok, false);
  assert.match(subContRes?.error ?? "", /子代理会话暂不支持斜杠命令/);
  assert.equal(executeCalls, 0);

  // 2. Concurrent double-send on draft while commands.list is pending only materializes ONCE
  //    and follows the materialized DSH session even for `executed` commands (e.g. /goal)
  const draft = await actions.createSession("local", "metis");
  assert.ok(draft);
  const p1 = actions.sendMessage(draft!.id, "/goal ship v1");
  const p2 = actions.sendMessage(draft!.id, "/goal ship v1");
  resolveList({ ok: true, data: { commands: SAMPLE_CATALOG } });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1, { ok: true });
  assert.equal(r2, undefined);
  assert.equal(createCalls, 1);
  assert.equal(executeCalls, 1);
  assert.deepEqual(followed, ["real-s-1"]);

  // 3. Draft /compact rejects without creating a session
  const draft2 = await actions.createSession("local", "metis");
  assert.ok(draft2);
  const compactRes = await actions.sendMessage(draft2!.id, "/compact");
  assert.equal(compactRes?.ok, false);
  assert.match(compactRes?.error ?? "", /尚无会话内容可压缩/);
  assert.equal(createCalls, 1);
  assert.equal(state.draftSession?.id, draft2!.id);

  // 4. commandReceiptsMatch does not coalesce an error receipt onto a success optimistic receipt
  const optSuccess = {
    id: "cmd-opt-1",
    seq: 1,
    role: "assistant" as const,
    content: "已切入计划模式（plan）",
    timestamp: "10:00",
    createdAt: 1_700_000_001_000,
    receipt: {
      kind: "command" as const,
      decision: "success",
      status: "success" as const,
      title: "/plan",
      commandName: "plan",
      detail: "已切入计划模式（plan）",
      hostLabel: "本机",
    },
  };
  const authError = {
    id: "cmd-dsh-err",
    seq: 2,
    role: "assistant" as const,
    content: "unknown preset plan",
    timestamp: "10:00",
    createdAt: 1_700_000_001_200,
    receipt: {
      kind: "command" as const,
      decision: "error",
      status: "error" as const,
      title: "/permission",
      commandName: "permission",
      detail: "unknown preset plan",
      hostLabel: "本机",
    },
  };
  assert.equal(commandReceiptsMatch(optSuccess, authError), false);
});

test("electron-bridge followActive merges authoritative history when existing messages include optimistic command receipts", async () => {
  const api = {
    workbench: {
      snapshot: async () => ({
        ok: true,
        data: {
          deviceId: "dev-1",
          publicKeyPem: "pk",
          hubConnected: false,
          nodes: [
            { id: "local", name: "本机", kind: "local-private", status: "online" },
          ],
        },
      }),
    },
    config: { get: async () => ({ ok: true, data: {} }) },
    view: { getZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }) },
    workspaces: {
      list: async () => ({
        ok: true,
        data: {
          items: [
            { workspaceId: "ws-1", title: "metis", path: "/repo/metis", sessionIds: [] },
          ],
        },
      }),
    },
    sessions: {
      list: async () => ({ ok: true, data: { items: [] } }),
      create: async () => ({ ok: true, data: { sessionId: "s-new" } }),
      setPermission: async () => ({ ok: true, data: {} }),
      follow: async () => ({ ok: true, data: {} }),
      unfollow: async () => ({ ok: true, data: {} }),
    },
    chat: {
      send: async () => ({ ok: true, data: {} }),
      history: async () => ({
        ok: true,
        data: {
          records: [
            {
              seq: 1,
              time: 1_700_000_001_000,
              event: { type: "user/message", data: { content: [{ type: "text", text: "你好" }] } },
            },
            {
              seq: 2,
              time: 1_700_000_002_000,
              event: { type: "assistant/message", data: { content: [{ type: "text", text: "你好！已收到" }] } },
            },
          ],
        },
      }),
    },
    models: {
      list: async () => ({
        ok: true,
        data: {
          routableProviders: ["deepseek"],
          groups: [
            {
              id: "deepseek",
              name: "DeepSeek",
              models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }],
            },
          ],
        },
      }),
      listConfigurable: async () => ({ ok: true, data: [] }),
      select: async () => ({ ok: true, data: {} }),
    },
    settings: { describe: async () => ({ ok: true, data: [] }) },
    mcp: { status: async () => ({ ok: true, data: [] }) },
    acp: {
      enginesList: async () => ({ ok: true, data: { engines: [] } }),
      sessionsList: async () => ({ ok: true, data: { sessions: [] } }),
    },
    commands: {
      list: async () => ({ ok: true, data: { commands: SAMPLE_CATALOG } }),
    },
  };

  const bridge = createElectronBridge(api as never);
  await flushMicrotasks();
  const draft = await bridge.createSession("local", "metis");
  assert.ok(draft);
  // Run /plan locally in draft (creates cmd-opt-*), then send normal message
  assert.deepEqual(await bridge.sendMessage(draft!.id, "/plan"), { ok: true });
  await bridge.sendMessage(draft!.id, "你好");
  await flushMicrotasks();

  const snap = await bridge.getSnapshot();
  const msgs = snap.messagesBySession["s-new"] ?? [];
  assert.ok(
    msgs.some((m) => m.role === "assistant" && m.content.includes("你好！已收到")),
    "authoritative assistant message from chat.history must be merged, not dropped",
  );
});

test("FALLBACK_METIS_PLATFORM_COMMANDS includes /status and /model and syncs statePatch.model & reasoningEffort", async () => {
  const statusCmd = FALLBACK_METIS_PLATFORM_COMMANDS.find(
    (c) => c.name === "status",
  );
  assert.ok(statusCmd);
  assert.deepEqual(statusCmd?.aliases, ["状态"]);

  const modelCmd = FALLBACK_METIS_PLATFORM_COMMANDS.find(
    (c) => c.name === "model",
  );
  assert.ok(modelCmd);
  assert.deepEqual(modelCmd?.aliases, ["模型"]);
  assert.equal(modelCmd?.inputHint, "[provider/]model [effort]");

  // Materialized session: statePatch.model & statePatch.reasoningEffort update session immediately
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()] as never;
  state.sessions = [
    makeSession("s-model-1", {
      provider: "deepseek",
      model: "deepseek-chat",
      effort: "low",
    }),
  ];
  const execCalls: Array<{ sessionId: string; line: string }> = [];
  const actions = createElectronSessionActions({
    api: {
      commands: {
        execute: async (req: { sessionId: string; line: string }) => {
          execCalls.push(req);
          if (req.line.startsWith("/status")) {
            return {
              ok: true,
              data: {
                outcome: "executed",
                commandName: "status",
                message: "引擎：dsh（dsh）\n状态：idle",
              },
            };
          }
          return {
            ok: true,
            data: {
              outcome: "executed",
              commandName: "model",
              message: "已切换模型为 openai/gpt-5（推理强度：high）",
              statePatch: {
                model: "gpt-5",
                reasoningEffort: "high",
              },
            },
          };
        },
      },
    } as never,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });

  const statusRes = await actions.sendMessage("s-model-1", "/status");
  assert.deepEqual(statusRes, { ok: true });
  assert.equal(execCalls[0]?.line, "/status");

  const modelRes = await actions.sendMessage("s-model-1", "/model openai/gpt-5 high");
  assert.deepEqual(modelRes, { ok: true });
  assert.equal(state.sessions[0]?.provider, "openai");
  assert.equal(state.sessions[0]?.model, "gpt-5");
  assert.equal(state.sessions[0]?.effort, "high");
  assert.ok(
    state.messagesBySession["s-model-1"]?.some(
      (m) =>
        m.receipt?.kind === "command" &&
        m.receipt.commandName === "model" &&
        m.content.includes("gpt-5"),
    ),
  );
});

test("draft sessions handle /status, /状态, /model, and /模型 locally without materializing an empty session (Electron & Mock)", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()] as never;
  state.modelCatalogByNode["local"] = [
    {
      id: "deepseek-chat",
      provider: "deepseek",
      providerName: "DeepSeek",
      displayName: "DeepSeek Chat",
      supportsTools: true,
      supportsVision: false,
      reasoning: { kind: "none" },
      configured: true,
    },
  ];
  let createCalled = 0;
  let executeCalled = 0;
  const actions = createElectronSessionActions({
    api: {
      sessions: {
        create: async () => {
          createCalled += 1;
          return { ok: true, data: { sessionId: "unexpected" } };
        },
      },
      commands: {
        list: async () => ({
          ok: true,
          data: { commands: [...FALLBACK_METIS_PLATFORM_COMMANDS] },
        }),
        execute: async () => {
          executeCalled += 1;
          return { ok: true, data: { outcome: "executed" } };
        },
      },
    } as never,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });

  const draft = await actions.createSession("local", "metis");
  assert.ok(draft);
  const draftId = draft!.id;

  // /状态 shows draft status summary without creating session
  assert.deepEqual(await actions.sendMessage(draftId, "/状态"), { ok: true });
  assert.equal(createCalled, 0);
  assert.equal(executeCalled, 0);
  assert.equal(state.draftSession?.id, draftId);
  assert.equal(state.sessions.length, 0);
  const statusMsg = state.messagesBySession[draftId]?.at(-1);
  assert.equal(statusMsg?.receipt?.commandName, "status");
  assert.match(statusMsg?.content ?? "", /deepseek\/deepseek-chat/);
  assert.match(statusMsg?.content ?? "", /权限模式：default/);

  // /model with no args displays current draft model
  assert.deepEqual(await actions.sendMessage(draftId, "/model"), { ok: true });
  const showModelMsg = state.messagesBySession[draftId]?.at(-1);
  assert.equal(showModelMsg?.receipt?.commandName, "model");
  assert.match(showModelMsg?.content ?? "", /当前模型：deepseek\/deepseek-chat/);

  // /模型 with [provider/]model [effort] updates draft locally without creating session
  assert.deepEqual(
    await actions.sendMessage(draftId, "/模型 openai/gpt-5 high"),
    { ok: true },
  );
  assert.equal(createCalled, 0);
  assert.equal(state.draftSession?.provider, "openai");
  assert.equal(state.draftSession?.model, "gpt-5");
  assert.equal(state.draftSession?.effort, "high");

  // /model with effort-only updates draft.effort
  assert.deepEqual(await actions.sendMessage(draftId, "/model medium"), {
    ok: true,
  });
  assert.equal(state.draftSession?.model, "gpt-5");
  assert.equal(state.draftSession?.effort, "medium");
  assert.equal(createCalled, 0);

  // Mock bridge parity on draft session
  const mock = createMockBridge("normal");
  const mockDraft = await mock.createSession("local", "metis");
  assert.ok(mockDraft);
  const initialCount = (await mock.getSnapshot()).sessions.length;
  assert.deepEqual(await mock.sendMessage(mockDraft!.id, "/状态"), { ok: true });
  assert.deepEqual(
    await mock.sendMessage(mockDraft!.id, "/模型 anthropic/claude-sonnet max"),
    { ok: true },
  );
  const afterMock = await mock.getSnapshot();
  assert.equal(afterMock.sessions.length, initialCount);
  assert.equal(afterMock.draftSession?.id, mockDraft!.id);
  assert.equal(afterMock.draftSession?.provider, "anthropic");
  assert.equal(afterMock.draftSession?.model, "claude-sonnet");
  assert.equal(afterMock.draftSession?.effort, "max");
});

test("electron-bridge avoids duplicate runtime:engines when acp:enginesList is present and silently falls back when absent", async () => {
  let runtimeEnginesCalls = 0;
  let acpEnginesCalls = 0;
  const baseApi = {
    workbench: {
      snapshot: async () => ({
        ok: true,
        data: {
          deviceId: "dev-1",
          publicKeyPem: "pk",
          hubConnected: false,
          nodes: [
            { id: "local", name: "本机", kind: "local-private", status: "online" },
          ],
        },
      }),
    },
    config: { get: async () => ({ ok: true, data: {} }) },
    view: { getZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }) },
    workspaces: { list: async () => ({ ok: true, data: { items: [] } }) },
    sessions: { list: async () => ({ ok: true, data: { items: [] } }) },
    models: {
      list: async () => ({ ok: true, data: { models: [] } }),
      listConfigurable: async () => ({ ok: true, data: [] }),
    },
    settings: { describe: async () => ({ ok: true, data: [] }) },
    mcp: { status: async () => ({ ok: true, data: [] }) },
  };

  // 1. When acp.enginesList is available, hydration must NOT also call runtime.engines
  const bridgeWithAcp = createElectronBridge({
    ...baseApi,
    acp: {
      enginesList: async () => {
        acpEnginesCalls += 1;
        return { ok: true, data: { engines: [] } };
      },
    },
    runtime: {
      engines: async () => {
        runtimeEnginesCalls += 1;
        return { ok: true, data: { engines: [] } };
      },
    },
  } as never);
  await flushMicrotasks();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(acpEnginesCalls, 1);
  assert.equal(runtimeEnginesCalls, 0);
  assert.equal((await bridgeWithAcp.getSnapshot()).lastError, null);

  // 2. When acp.enginesList is absent, falls back to runtime.engines and ignores 404 on old nodes
  let failEngines = false;
  const bridgeFallback = createElectronBridge({
    ...baseApi,
    runtime: {
      engines: async () => {
        if (failEngines) {
          return { ok: false, code: "UNSUPPORTED", error: "HTTP 404 Not Found" };
        }
        return {
          ok: true,
          data: {
            engines: [
              {
                engineId: "dsh",
                displayName: "Metis Native",
                protocol: "dsh",
                available: true,
                capabilities: {
                  supportsQueue: true,
                  supportsSteer: true,
                  supportsFork: true,
                  supportsDelete: false,
                  supportsResume: true,
                  supportsQuestions: true,
                  supportsPermissionModes: true,
                  supportsTurnDiff: true,
                  supportsSubagentCancel: true,
                  supportsCompact: true,
                },
              },
            ],
          },
        };
      },
    },
  } as never);
  await flushMicrotasks();
  await new Promise((r) => setTimeout(r, 10));
  const snap1 = await bridgeFallback.getSnapshot();
  assert.equal(snap1.runtimeEnginesByNode?.["local"]?.length, 1);
  assert.equal(snap1.runtimeEnginesByNode?.["local"]?.[0]?.engineId, "dsh");
  assert.equal(snap1.lastError, null);

  // Old node returning 404 does not surface lastError
  failEngines = true;
  await bridgeFallback.refreshLiveState();
  await flushMicrotasks();
  await new Promise((r) => setTimeout(r, 10));
  const snap2 = await bridgeFallback.getSnapshot();
  assert.equal(snap2.lastError, null);
});

test("parseModelCommandArgs and draft/live /model preserve multi-slash model names across DSH and ACP", async () => {
  assert.deepEqual(
    parseModelCommandArgs("openrouter/anthropic/claude-sonnet-4 high"),
    {
      provider: "openrouter",
      model: "anthropic/claude-sonnet-4",
      effort: "high",
    },
  );
  assert.deepEqual(
    parseModelCommandArgs("anthropic/claude-3-7-sonnet high", {
      isAcp: true,
      engineId: "acp:opencode",
    }),
    {
      model: "anthropic/claude-3-7-sonnet",
      effort: "high",
    },
  );
  assert.deepEqual(
    parseModelCommandArgs("acp:opencode/anthropic/claude-3-7-sonnet medium", {
      isAcp: true,
      engineId: "acp:opencode",
    }),
    {
      model: "anthropic/claude-3-7-sonnet",
      effort: "medium",
    },
  );

  // ACP draft /model anthropic/claude-3-7-sonnet high must NOT overwrite draft.provider
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()] as never;
  const draft = makeSession("draft:1", {
    isDraft: true,
    provider: "acp:opencode",
    model: "openai/gpt-5",
  });
  state.draftSession = draft;
  state.activeSessionId = draft.id;

  const actions = createElectronSessionActions({
    api: {
      commands: {
        execute: async () => ({
          ok: true,
          data: {
            outcome: "executed" as const,
            commandName: "model",
            message: "已切换模型为 openrouter/anthropic/claude-sonnet-4",
            statePatch: {
              provider: "openrouter",
              model: "anthropic/claude-sonnet-4",
              reasoningEffort: "high",
            },
          },
        }),
      },
    } as never,
    state,
    emit: () => {},
    recordError: (res, fallback) => {
      state.lastError = res?.error ?? fallback;
    },
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });

  const acpDraftRes = await actions.sendMessage(
    draft.id,
    "/model anthropic/claude-3-7-sonnet high",
  );
  assert.equal(acpDraftRes?.ok, true);
  assert.equal(draft.provider, "acp:opencode");
  assert.equal(draft.model, "anthropic/claude-3-7-sonnet");
  assert.equal(draft.effort, "high");

  // Live DSH session receiving statePatch with provider + slash-bearing model must NOT re-split
  const dshLive = makeSession("s-dsh-openrouter", {
    provider: "deepseek",
    model: "deepseek-chat",
  });
  state.sessions = [dshLive];
  state.activeSessionId = dshLive.id;
  const liveRes = await actions.sendMessage(
    dshLive.id,
    "/model openrouter/anthropic/claude-sonnet-4 high",
  );
  assert.equal(liveRes?.ok, true);
  assert.equal(dshLive.provider, "openrouter");
  assert.equal(dshLive.model, "anthropic/claude-sonnet-4");
  assert.equal(dshLive.effort, "high");
});
