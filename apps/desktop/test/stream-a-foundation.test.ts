import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { NodeDescriptor, ProviderQuotaSnapshot } from "@metis/protocol";
import { safeRemoveTree } from "../../../scripts/safe-rm.mjs";
import {
  DesktopConfigStore,
  PrivateLocalServerManager,
  buildDesktopNodeList,
  fetchLocalHealthIdentity,
} from "../dist/main.js";
import { dispatchNodeRpc } from "../dist/node-rpc-dispatch.js";
import {
  formatMultiQuestionSemanticPayload,
  formatSemanticQuestionAnswer,
  parseSemanticQuestionAnswerText,
} from "../renderer/bridge/ask-question-semantics.ts";
import {
  buildAcpElicitationChoiceContent,
  normalizeAcpPendingElicitation,
  tryExtractChoiceQuestionsFromElicitationSchema,
} from "../renderer/bridge/electron-acp.ts";
import { buildInitialLiveSnapshot } from "../renderer/bridge/electron-hydrate.ts";
import type { ElectronDesktopApi } from "../renderer/bridge/electron-ipc-types.ts";
import { createElectronSessionActions } from "../renderer/bridge/electron-session-actions.ts";
import { isInternalMetisControlCwd } from "../renderer/bridge/path-utils.ts";
import {
  resolveResidentQuotaEntries,
  upsertNodeQuotaSnapshot,
} from "../renderer/bridge/quota-store.ts";
import type { HostNode, SessionItem } from "../renderer/bridge/types.ts";

function makeHost(overrides: Partial<HostNode> = {}): HostNode {
  return {
    id: "local",
    name: "nixos-desktop",
    kind: "local-private",
    isLocal: true,
    platform: "linux",
    status: "online",
    workspaces: ["metis"],
    runningCount: 0,
    approvalCount: 0,
    ...overrides,
  };
}

function makeSession(
  id: string,
  overrides: Partial<SessionItem> = {},
): SessionItem {
  return {
    id,
    hostId: "local",
    hostName: "nixos-desktop",
    project: "metis",
    cwd: "/home/u/project/metis",
    title: id,
    status: "idle",
    archived: false,
    updatedLabel: "刚刚",
    telemetry: {
      hostName: "nixos-desktop",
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

test("embedded-private local server probes /metis/health for nodeId & hostName and deduplicates hub:<nodeId> in buildDesktopNodeList", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-stream-a-local-"));
  const healthServer = createServer((req, res) => {
    if (req.url === "/metis/health") {
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          ok: true,
          nodeId: "nixos-desktop",
          name: "nixos-desktop",
          metisVersion: "0.2.0",
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) =>
    healthServer.listen(0, "127.0.0.1", () => resolve()),
  );
  const port = (healthServer.address() as AddressInfo).port;
  const scriptPath = join(dir, "fake-embedded-health.mjs");
  writeFileSync(
    scriptPath,
    `console.log("[metis-server] listening: http://127.0.0.1:${port}");\nsetInterval(() => {}, 10_000);\n`,
    "utf8",
  );

  const manager = new PrivateLocalServerManager({
    serverBinPath: scriptPath,
    metisHome: dir,
    runtimeExecutable: process.execPath,
    host: "127.0.0.1",
    port: 0,
    startupTimeoutMs: 5_000,
    reuseExternalServer: false,
  });

  try {
    const directHealth = await fetchLocalHealthIdentity(`http://127.0.0.1:${port}`);
    assert.deepEqual(directHealth, {
      nodeId: "nixos-desktop",
      name: "nixos-desktop",
      version: "0.2.0",
    });

    const ready = await manager.start();
    assert.equal(ready.phase, "ready");
    assert.equal(ready.reusedExternal, false);
    assert.equal(ready.mode, "embedded-private");
    assert.equal(ready.nodeId, "nixos-desktop");
    assert.equal(ready.hostName, "nixos-desktop");

    const store = new DesktopConfigStore(join(dir, "desktop-config.json"));
    const config = store.update({
      hubUrl: "https://hub.example.com",
      enableLocalPrivate: true,
    });
    const hubNodes: NodeDescriptor[] = [
      {
        nodeId: "nixos-desktop",
        name: "nixos-desktop",
        platform: "linux",
        arch: "x64",
        dshVersion: "0.2.2",
        metisVersion: "0.2.0",
        tags: ["local"],
        status: "online",
        lastSeenAt: Date.now(),
      },
      {
        nodeId: "mac-studio",
        name: "Mac Studio",
        platform: "darwin",
        arch: "arm64",
        dshVersion: "0.2.2",
        metisVersion: "0.2.0",
        tags: [],
        status: "online",
        lastSeenAt: Date.now(),
      },
    ];

    const nodes = buildDesktopNodeList({
      config,
      localState: ready,
      hubNodes,
    });
    assert.deepEqual(
      nodes.map((n) => n.id),
      ["local-private", "hub:mac-studio"],
    );
    assert.equal(nodes[0]?.name, "nixos-desktop");
  } finally {
    await manager.stopAndWait(1_000);
    healthServer.close();
    safeRemoveTree(dir);
  }
});

test("isInternalMetisControlCwd & sessions:list block all $METIS_HOME internal paths (except worktrees/**) and origin=chief/sidecar", async () => {
  const metisHome = "/home/u/.metis";
  for (const blocked of [
    "/home/u/.metis",
    "/home/u/.metis/work/chief",
    "/home/u/.metis/work/sidecar",
    "/home/u/.metis/work/scratch",
    "/home/u/.metis/acp-cwd",
    "/home/u/.metis/acp-overlay/agy",
    "/home/u/.metis/acp-sessions",
    "/home/u/.metis/drafts",
    "/home/u/.metis/host",
    "C:\\Users\\alice\\.metis\\work\\chief",
  ]) {
    assert.equal(
      isInternalMetisControlCwd(blocked, metisHome),
      true,
      `expected ${blocked} to be blocked`,
    );
  }
  assert.equal(
    isInternalMetisControlCwd("/home/u/.metis/worktrees/metis/wt-1", metisHome),
    false,
  );
  assert.equal(isInternalMetisControlCwd("/home/u/project/metis", metisHome), false);

  const rpcCtx = {
    handle: {
      invoke: async (ns: string, fn: string) => {
        if (ns === "session" && fn === "list") {
          return {
            items: [
              { sessionId: "s-user", origin: "user", cwd: "/home/u/project/metis" },
              { sessionId: "s-wt", origin: "user", cwd: "/home/u/.metis/worktrees/metis/wt-1" },
              { sessionId: "s-chief-origin", origin: "chief", cwd: "/home/u/project/metis" },
              { sessionId: "s-chief-cwd", origin: "user", cwd: "/home/u/.metis/work/chief" },
              { sessionId: "s-sidecar", origin: "sidecar", cwd: "/home/u/.metis/work/sidecar" },
              { sessionId: "s-scratch", origin: "user", cwd: "/home/u/.metis/work/scratch" },
              { sessionId: "s-host", origin: "user", cwd: "/home/u/.metis/host" },
            ],
          };
        }
        return {};
      },
    } as never,
    streams: new Map(),
    waterfalls: new Map(),
    nextId: () => 1,
  };

  const listed = await dispatchNodeRpc(rpcCtx, "sessions:list", {});
  assert.equal(listed.ok, true);
  const ids = ((listed.data as { items: Array<{ sessionId: string }> }).items ?? []).map(
    (x) => x.sessionId,
  );
  assert.deepEqual(ids.sort(), ["s-user", "s-wt"]);
});

test("unified dual-engine deleteSession supports 5s undo, auto-commit timer, busy guard, and 405/501 fallback to archive", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost());
  state.sessions.push(
    makeSession("dsh-busy", { status: "running" }),
    makeSession("dsh-legacy", { status: "idle" }),
    makeSession("dsh-sibling", { status: "idle" }),
  );
  state.activeSessionId = "dsh-legacy";

  const deleteCalls: string[] = [];
  const archiveCalls: string[] = [];
  const api = {
    sessions: {
      delete: async (req: { sessionId: string }) => {
        deleteCalls.push(req.sessionId);
        // Simulate an older remote server returning 501 UNSUPPORTED_OPERATION on DSH delete
        return {
          ok: false,
          code: "UNSUPPORTED_OPERATION",
          error: "HTTP 501 UNSUPPORTED_OPERATION",
        };
      },
      archive: async (req: { sessionId: string }) => {
        archiveCalls.push(req.sessionId);
        return { ok: true, data: { ok: true } };
      },
    },
  } as unknown as ElectronDesktopApi;

  const actions = createElectronSessionActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async () => {},
    hydrateAndSync: async () => {},
    deleteUndoWindowMs: 30,
  });

  // 1. Busy session requires confirmation when force is not set
  const busyRes = await actions.deleteSession!("dsh-busy");
  assert.equal(busyRes.ok, false);
  assert.equal(busyRes.code, "SESSION_BUSY");
  assert.equal(busyRes.requiresConfirm, true);

  // 2. Soft-delete hides immediately & switches active session smoothly; auto-timer commits with fallback to archive
  const delRes = await actions.deleteSession!("dsh-legacy");
  assert.equal(delRes.ok, true);
  assert.ok(delRes.undoId);
  assert.equal(state.activeSessionId, "dsh-sibling");
  assert.deepEqual(state.pendingDeleteSessionIds, ["dsh-legacy"]);
  assert.equal(deleteCalls.length, 0);

  await new Promise((r) => setTimeout(r, 70));
  assert.deepEqual(deleteCalls, ["dsh-legacy"]);
  assert.deepEqual(archiveCalls, ["dsh-legacy"]);
  assert.deepEqual(state.pendingDeleteSessionIds, []);
  assert.equal(state.lastPendingDelete, null);
});

test("resolveResidentQuotaEntries is decoupled from activeSession, preserves cached pools while refreshing, and surfaces remote low-quota alerts only when running", () => {
  const hosts = [
    makeHost({ id: "local", name: "nixos-desktop", isLocal: true }),
    makeHost({ id: "remote-gpu", name: "Lab GPU", isLocal: false }),
    makeHost({ id: "remote-idle", name: "Idle Box", isLocal: false }),
  ];
  const sessions = [
    makeSession("s-remote-run", { hostId: "remote-gpu", status: "running" }),
    makeSession("s-remote-idle", { hostId: "remote-idle", status: "idle" }),
  ];

  const okSnap: ProviderQuotaSnapshot = {
    sourceKey: "acp:agy",
    engineId: "agy",
    displayName: "Antigravity",
    source: "cli_probe",
    status: "ok",
    fetchedAt: 1000,
    pools: [
      {
        poolId: "gemini",
        label: "Gemini",
        state: "available",
        meters: [{ meterId: "weekly", remainingPercent: 77, usedPercent: 23 }],
      },
    ],
  };
  const authSnap: ProviderQuotaSnapshot = {
    sourceKey: "acp:codex",
    engineId: "codex",
    displayName: "Codex",
    source: "cli_probe",
    status: "auth_required",
    fetchedAt: 1000,
    pools: [],
  };
  const remoteLowSnap: ProviderQuotaSnapshot = {
    sourceKey: "acp:agy",
    engineId: "agy",
    displayName: "Antigravity",
    source: "cli_probe",
    status: "ok",
    fetchedAt: 1000,
    pools: [
      {
        poolId: "gemini",
        label: "Gemini",
        state: "available",
        meters: [{ meterId: "weekly", remainingPercent: 12, usedPercent: 88 }],
      },
    ],
  };

  const snapState = buildInitialLiveSnapshot();
  upsertNodeQuotaSnapshot(snapState, "local", okSnap);
  // Incoming refreshing=true with empty pools must preserve cached numeric pools
  upsertNodeQuotaSnapshot(snapState, "local", {
    ...okSnap,
    status: "unavailable",
    refreshing: true,
    pools: [],
    fetchedAt: 2000,
  });
  assert.equal(snapState.quotaByNodeSource["local::acp:agy"]?.pools.length, 1);
  assert.equal(snapState.quotaByNodeSource["local::acp:agy"]?.refreshing, true);

  upsertNodeQuotaSnapshot(snapState, "local", authSnap);
  upsertNodeQuotaSnapshot(snapState, "remote-gpu", remoteLowSnap);
  upsertNodeQuotaSnapshot(snapState, "remote-idle", remoteLowSnap);

  const entries = resolveResidentQuotaEntries({
    quotaByNodeSource: snapState.quotaByNodeSource,
    activeHostId: "local",
    hosts,
    sessions,
  });

  // Active host auth_required + ready cached pool, plus remote-gpu low alert (remote-idle excluded!)
  assert.deepEqual(
    entries.map((e) => `${e.nodeId}:${e.sourceKey}`),
    ["local:acp:codex", "local:acp:agy", "remote-gpu:acp:agy"],
  );
  assert.equal(entries[0]?.isAuthRequired, true);
  assert.equal(entries[1]?.minRemainingPercent, 77);
  assert.equal(entries[2]?.isLow, true);
  assert.equal(entries[2]?.minRemainingPercent, 12);

  // Empty when no quota-capable engine is configured
  assert.deepEqual(
    resolveResidentQuotaEntries({
      quotaByNodeSource: {},
      activeHostId: "local",
      hosts,
      sessions,
    }),
    [],
  );
});

test("AskUser 3-state semantics and ACP elicitation schema choice extraction + round-trip", () => {
  const qItem = {
    id: "strategy",
    question: "Select deployment strategy",
    header: "Strategy",
  };

  // State A: preset only
  const stateA = formatSemanticQuestionAnswer(qItem, {
    selected: ["Canary"],
    custom: "",
  });
  assert.equal(stateA.kind, "preset_only");
  assert.equal(stateA.modelText, "[Selected Option]: Canary");
  assert.deepEqual(parseSemanticQuestionAnswerText(stateA.modelText), {
    kind: "preset_only",
    selected: ["Canary"],
  });

  // State B: preset + supplement
  const stateB = formatSemanticQuestionAnswer(qItem, {
    selected: ["Canary"],
    custom: "Hold at 5% for 30m",
  });
  assert.equal(stateB.kind, "preset_with_supplement");
  assert.match(stateB.modelText, /^\[Selected Option\]: Canary\n\[Additional User Supplement \/ Constraint\]: Hold at 5% for 30m/);
  assert.deepEqual(parseSemanticQuestionAnswerText(stateB.modelText), {
    kind: "preset_with_supplement",
    selected: ["Canary"],
    custom: "Hold at 5% for 30m",
  });

  // State C: custom only (no preset)
  const stateC = formatSemanticQuestionAnswer(qItem, {
    selected: [],
    custom: "Deploy straight to staging",
  });
  assert.equal(stateC.kind, "custom_only");
  assert.match(stateC.modelText, /^\[Custom Answer — No Preset Option Selected\]: Deploy straight to staging/);
  assert.deepEqual(parseSemanticQuestionAnswerText(stateC.modelText), {
    kind: "custom_only",
    selected: [],
    custom: "Deploy straight to staging",
  });

  // Multi-question helper
  const multi = formatMultiQuestionSemanticPayload(
    [qItem, { id: "q2", question: "Rollback?", header: "Rollback" }],
    {
      strategy: { selected: ["Canary"], custom: "" },
      q2: { selected: [], custom: "Manual only" },
    },
  );
  assert.equal(multi.answers.length, 2);
  assert.match(multi.summaryText, /Q1 \(Strategy\):/);
  assert.match(multi.summaryText, /Q2 \(Rollback\):/);

  // ACP elicitation schema choice extraction: lifts enum + synthetic Other + paired other field
  const lifted = tryExtractChoiceQuestionsFromElicitationSchema(
    {
      type: "object",
      properties: {
        strategy: {
          type: "string",
          title: "Strategy",
          description: "Pick rollout strategy",
          enum: ["Canary", "Blue-Green", "Rolling", "Recreate", "Other"],
        },
        strategy_other: {
          type: "string",
          title: "Other details",
        },
      },
      required: ["strategy"],
    },
    "How should we roll out?",
  );
  assert.ok(lifted);
  assert.equal(lifted.questions.length, 1);
  assert.deepEqual(
    lifted.questions[0]?.options.map((o) => o.label),
    ["Canary", "Blue-Green", "Rolling", "Recreate"],
  );
  assert.equal(lifted.acpFieldMap[0]?.choiceField, "strategy");
  assert.equal(lifted.acpFieldMap[0]?.otherField, "strategy_other");
  assert.equal(lifted.acpFieldMap[0]?.otherEnumValue, "Other");

  // normalizeAcpPendingElicitation lifts form -> choice with acpFieldMap
  const normalized = normalizeAcpPendingElicitation(
    {
      requestId: "elic-1",
      mode: "form",
      message: "How should we roll out?",
      schema: {
        type: "object",
        properties: {
          strategy: {
            type: "string",
            enum: ["Canary", "Blue-Green", "其他"],
          },
          other: {
            type: "string",
          },
        },
      },
    },
    "acp-agy-1",
  );
  assert.ok(normalized);
  assert.equal(normalized.mode, "choice");
  assert.equal(normalized.acpFieldMap?.length, 1);
  assert.deepEqual(
    normalized.options.map((o) => o.label),
    ["Canary", "Blue-Green"],
  );

  // Round-trip State B & State C back into ACP elicitation content
  const contentB = buildAcpElicitationChoiceContent({
    question: normalized,
    answers: [stateB],
  });
  assert.equal(contentB.strategy, "Canary");
  assert.equal(contentB.other, "Hold at 5% for 30m");
  assert.ok(typeof contentB.summary === "string" && contentB.summary.includes("[Additional User Supplement"));

  const contentC = buildAcpElicitationChoiceContent({
    question: normalized,
    answers: [stateC],
  });
  assert.equal(contentC.strategy, "其他");
  assert.equal(contentC.other, "Deploy straight to staging");

  // Heterogeneous form rejection (password / uri / number / boolean / unpaired text)
  assert.equal(
    tryExtractChoiceQuestionsFromElicitationSchema({
      type: "object",
      properties: {
        env: { type: "string", enum: ["staging", "prod"] },
        api_token: { type: "string", format: "password" },
      },
    }),
    null,
  );
  assert.equal(
    tryExtractChoiceQuestionsFromElicitationSchema({
      type: "object",
      properties: {
        env: { type: "string", enum: ["staging", "prod"] },
        retries: { type: "number" },
      },
    }),
    null,
  );
  assert.equal(
    tryExtractChoiceQuestionsFromElicitationSchema({
      type: "object",
      properties: {
        env: { type: "string", enum: ["staging", "prod"] },
        dryRun: { type: "boolean" },
      },
    }),
    null,
  );
  assert.equal(
    tryExtractChoiceQuestionsFromElicitationSchema({
      type: "object",
      properties: {
        env: { type: "string", enum: ["staging", "prod"] },
        serviceName: { type: "string" },
      },
    }),
    null,
  );
});

test("F5 regression: forced soft-delete of a busy session stops running tasks immediately (before undo expiry) and restores idle on undo", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push(makeHost());
  state.sessions.push(
    makeSession("dsh-busy", { status: "running" }),
    makeSession("dsh-child-busy", {
      status: "running",
      origin: "subagent",
      parentSessionId: "dsh-busy",
    }),
    makeSession("dsh-idle", { status: "idle" }),
  );
  state.activeSessionId = "dsh-busy";

  const stopCalls: string[] = [];
  const deleteCalls: string[] = [];
  const api = {
    sessions: {
      stop: async (req: { sessionId: string }) => {
        stopCalls.push(req.sessionId);
        return { ok: true, data: { ok: true } };
      },
      abort: async (req: { sessionId: string }) => {
        stopCalls.push(req.sessionId);
        return { ok: true, data: { ok: true } };
      },
      delete: async (req: { sessionId: string }) => {
        deleteCalls.push(req.sessionId);
        return { ok: true, data: { ok: true } };
      },
    },
    runtime: {
      sessionCancel: async (req: { sessionId: string }) => {
        stopCalls.push(req.sessionId);
        return { ok: true, data: { ok: true } };
      },
    },
  } as unknown as ElectronDesktopApi;

  const actions = createElectronSessionActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => "ws-1",
    followActive: async () => {},
    hydrateAndSync: async () => {},
    deleteUndoWindowMs: 5_000,
  });

  // Unforced delete requires confirmation
  const blocked = await actions.deleteSession!("dsh-busy");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.requiresConfirm, true);
  assert.equal(stopCalls.length, 0);

  // Forced soft-delete immediately aborts running session + busy child BEFORE undo timer expires
  const forced = await actions.deleteSession!("dsh-busy", { force: true });
  assert.equal(forced.ok, true);
  assert.ok(forced.undoId);
  assert.deepEqual(stopCalls.sort(), ["dsh-busy", "dsh-child-busy"]);
  assert.equal(deleteCalls.length, 0, "backend delete waits for 5s undo window");
  assert.equal(
    state.sessions.some((s) => s.id === "dsh-busy"),
    false,
  );

  // Undoing within the 5s window restores stopped sessions in clean idle state
  const undone = await actions.undoDeleteSession!(forced.undoId);
  assert.equal(undone, true);
  const restoredParent = state.sessions.find((s) => s.id === "dsh-busy");
  const restoredChild = state.sessions.find((s) => s.id === "dsh-child-busy");
  assert.equal(restoredParent?.status, "idle");
  assert.equal(restoredChild?.status, "idle");
});
