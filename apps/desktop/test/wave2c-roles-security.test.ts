import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  MetisNodeHandle,
  MetisRemoteStream,
  MetisWaterfallHandler,
  MetisWaterfallMeta,
  NodeConnectionConfig,
  NodeConnectionState,
} from "@metis/dsh-adapter";
import {
  DEFAULT_GLOBAL_PERMISSION_BASELINE,
  parseMetisRoleSpec,
  type MetisEnvSettingsResponse,
  type MetisPermissionRule,
  type MetisRoleSpec,
  type MetisSessionGrant,
} from "@metis/protocol";
import type { MetisSessionArtifact } from "@metis/protocol/runtime";
import { safeRemoveTree } from "../../../scripts/safe-rm.mjs";
import {
  DesktopConfigStore,
  METIS_IPC_CHANNELS,
  NodeWaterfallRegistry,
  createNodeRpcAdapter,
  registerNativeIpc,
  type DesktopConfig,
  type DesktopNodeItem,
  type DesktopSnapshot,
  type NativeIpcMain,
  type NodeConnectionPoolLike,
  type StreamEvent,
} from "../dist/main.js";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.startsWith(".") &&
      !/\.[cm]?[jt]sx?$/.test(specifier) &&
      context.parentURL?.includes("/apps/desktop/renderer/")
    ) {
      for (const ext of [".ts", ".tsx"]) {
        try {
          return nextResolve(`${specifier}${ext}`, context);
        } catch {
          // try next extension
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const { normalizeApprovalPayload } = await import(
  "../renderer/bridge/dsh-telemetry.ts"
);
const { createMockBridge } = await import("../renderer/bridge/mock-bridge.ts");
const { DEFAULT_MOCK_ROLES } = await import(
  "../renderer/bridge/mock-fixtures.ts"
);
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const { BottomDock } = await import("../renderer/components/BottomDock.tsx");
const {
  AssistantArtifactsBar,
  InlineImageArtifactCard,
  isSafeInlineRasterImageMime,
} = await import("../renderer/components/ConversationPane.tsx");
const {
  ALL_RULE_CAPABILITIES,
  SettingsRolesTab,
  draftToRoleSpec,
  editableRowToRule,
  getCapabilityOptionsForRule,
  isProtectedConfigRedlineRule,
  roleToDraft,
  ruleToEditableRow,
} = await import("../renderer/components/SettingsRolesTab.tsx");
const { SettingsEnvironmentTab } = await import(
  "../renderer/components/SettingsEnvironmentTab.tsx"
);

function createFakeHandle(
  nodeId: string,
  opts: {
    fetchJson?: (path: string, init?: RequestInit) => unknown;
  } = {},
) {
  const waterfalls = new Map<string, MetisWaterfallHandler<unknown, unknown>>();
  const handle: MetisNodeHandle = {
    nodeId,
    getState: () => "connected" as NodeConnectionState,
    onStateChange: () => () => {},
    async invoke<T = unknown>(): Promise<T> {
      return {} as T;
    },
    openStream<TOut = unknown, TIn = unknown>(): MetisRemoteStream<TOut, TIn> {
      return {
        send() {},
        end() {},
        dispose() {},
        [Symbol.asyncIterator]() {
          return {
            async next() {
              return { done: true, value: undefined };
            },
          };
        },
      };
    },
    onEvent: () => () => {},
    onWaterfall(eventName, handler) {
      waterfalls.set(eventName, handler as MetisWaterfallHandler<unknown, unknown>);
      return () => {
        waterfalls.delete(eventName);
      };
    },
    async fetchJson<T = unknown>(path: string, init?: RequestInit): Promise<T> {
      if (opts.fetchJson) return (await opts.fetchJson(path, init)) as T;
      throw new Error(`HTTP 404 {"code":"NOT_FOUND","error":"Not found: ${path}"}`);
    },
    async fetchText(): Promise<string> {
      return "";
    },
    async dispose(): Promise<void> {},
  };
  return {
    handle,
    triggerWaterfall(eventName: string, payload: unknown, meta: MetisWaterfallMeta = {}) {
      const fn = waterfalls.get(eventName);
      assert.ok(fn, `expected waterfall listener for ${eventName}`);
      return fn(payload, meta);
    },
  };
}

test("NodeWaterfallRegistry NEVER bypasses strict approvals via sessionApprovalGrants, forwards strict/diffPreview/command/title, and clears grants on clearSessionApprovalGrants", async () => {
  const events: StreamEvent[] = [];
  let idSeq = 0;
  const fake = createFakeHandle("local");
  const registry = new NodeWaterfallRegistry(
    "local",
    fake.handle,
    (ev) => events.push(ev),
    () => 1_700_000_000_000,
    () => `ap-${++idSeq}`,
  );

  // 1. Grant non-strict bash tool for session s-1 via allow_session
  const firstPending = fake.triggerWaterfall(
    "approval/request",
    {
      callId: "c-normal-1",
      toolName: "bash",
      command: "pnpm test",
      reason: "需要确认执行命令",
    },
    { agentId: "s-1" },
  );
  assert.equal(registry.hasPendingApproval("c-normal-1"), true);
  assert.equal(events.at(-1)?.type, "approval.requested");
  assert.equal((events.at(-1)?.payload as Record<string, unknown>).strict, false);
  const res1 = registry.respondApproval("c-normal-1", "allow_session", true);
  assert.deepEqual(res1, { ok: true, data: { resolved: true } });
  assert.equal(await firstPending, "allowed-once");

  // 2. Subsequent non-strict bash call in s-1 IS auto-approved from cache
  const autoApproved = await fake.triggerWaterfall(
    "approval/request",
    { callId: "c-normal-2", toolName: "bash", command: "pnpm test" },
    { agentId: "s-1" },
  );
  assert.equal(autoApproved, "allowed-once");
  assert.equal(registry.hasPendingApproval("c-normal-2"), false);

  // 3. Strict approval (explicit strict: true) for the SAME toolName MUST NOT auto-approve!
  const diffPreview = "--- a/role.md\n+++ b/role.md\n@@ -1 +1 @@\n-old\n+new";
  const strictPending = fake.triggerWaterfall(
    "approval/request",
    {
      callId: "c-strict-1",
      toolName: "bash",
      strict: true,
      title: "修改全局权限基线",
      command: "git push --force origin main",
      diffPreview,
      reason: "高危操作须严格确认",
    },
    { agentId: "s-1" },
  );
  assert.equal(registry.hasPendingApproval("c-strict-1"), true);
  const strictEventPayload = events.at(-1)?.payload as Record<string, unknown>;
  assert.equal(strictEventPayload.strict, true);
  assert.equal(strictEventPayload.diffPreview, diffPreview);
  assert.equal(strictEventPayload.command, "git push --force origin main");
  assert.equal(strictEventPayload.title, "修改全局权限基线");

  // Even if caller passes allow_session + rememberSession: true for strict approval,
  // it resolves once and NEVER caches into sessionApprovalGrants.
  registry.respondApproval("c-strict-1", "allow_session", true);
  assert.equal(await strictPending, "allowed-once");

  // 4. Reason containing "[ask_strict]" MUST ALSO be treated as strict and never auto-approved or cached!
  const strictByReasonPending = fake.triggerWaterfall(
    "approval/request",
    {
      callId: "c-strict-2",
      toolName: "config_propose",
      reason: "[ask_strict] 修改角色配置需要人工严格确认",
    },
    { agentId: "s-2" },
  );
  assert.equal(registry.hasPendingApproval("c-strict-2"), true);
  assert.equal((events.at(-1)?.payload as Record<string, unknown>).strict, true);
  registry.respondApproval("c-strict-2", "allow_session", true);
  assert.equal(await strictByReasonPending, "allowed-once");

  const strictByReasonSecond = fake.triggerWaterfall(
    "approval/request",
    {
      callId: "c-strict-3",
      toolName: "config_propose",
      reason: "[ask_strict] 再次修改角色配置",
    },
    { agentId: "s-2" },
  );
  assert.equal(
    registry.hasPendingApproval("c-strict-3"),
    true,
    "strict approval must NEVER be cached into sessionApprovalGrants",
  );
  registry.respondApproval("c-strict-3", "deny");
  assert.equal(await strictByReasonSecond, "rejected");

  // 5. clearSessionApprovalGrants(sessionId) revokes local cache for s-1 immediately!
  registry.clearSessionApprovalGrants("s-1");
  const afterClearPending = fake.triggerWaterfall(
    "approval/request",
    { callId: "c-normal-3", toolName: "bash", command: "pnpm test" },
    { agentId: "s-1" },
  );
  assert.equal(
    registry.hasPendingApproval("c-normal-3"),
    true,
    "revoking session grants must force subsequent non-strict approval to prompt again",
  );
  registry.respondApproval("c-normal-3", "allow_once");
  assert.equal(await afterClearPending, "allowed-once");

  registry.dispose();
});

test("11 runtime role/permission/env/session-grant IPC channels route cleanly, clear local waterfall grants on revoke, forward roleId/onAsk on sessions:create, and degrade gracefully on 404", async () => {
  const metisHome = mkdtempSync(join(tmpdir(), "metis-wave2c-ipc-"));
  try {
    const configStore = new DesktopConfigStore(
      join(metisHome, "desktop-config.json"),
    );
    const cfg: DesktopConfig = configStore.loadOrInit();
    const calls: Array<{ path: string; method: string; body?: unknown }> = [];
    const sampleRole: MetisRoleSpec = {
      schemaVersion: 1,
      id: "reviewer",
      name: "只读审查",
      description: "只读代码审阅角色",
      source: "user",
      capabilities: ["fs.read", "search.code"],
      permissions: { sandbox: "read-only", onAsk: "deny" },
      prompt: "Review carefully.",
    };
    const sampleGrant: MetisSessionGrant = {
      id: "g-1",
      capability: "terminal.exec",
      scopeKey: "terminal.exec:pnpm test",
      label: "允许 pnpm test",
      createdAt: "2026-12-23T12:00:00.000Z",
    };
    const sampleEnv: MetisEnvSettingsResponse = {
      settings: { schemaVersion: 1, shell: "auto", direnv: { enabled: "auto" } },
      shell: {
        configured: "auto",
        resolved: "/bin/zsh",
        dialect: "posix",
        source: "env",
      },
      direnv: { available: true, version: "2.35.0", mode: "auto" },
    };

    const onlineFake = createFakeHandle("local", {
      fetchJson(path, init) {
        const method = init?.method ?? "GET";
        const body =
          typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        calls.push({ path, method, body });
        if (path === "/api/metis/sessions" && method === "POST") {
          return { ok: true, sessionId: "ses-role-1" };
        }
        if (path === "/api/metis/runtime/roles" && method === "GET") {
          return { roles: [sampleRole] };
        }
        if (path === "/api/metis/runtime/roles?id=reviewer" && method === "GET") {
          return { role: sampleRole, markdown: "---\nid: reviewer\n---\nReview." };
        }
        if (path === "/api/metis/runtime/roles" && method === "PUT") {
          return { role: sampleRole, markdown: "---\nid: reviewer\n---\nReview." };
        }
        if (path === "/api/metis/runtime/roles?id=reviewer" && method === "DELETE") {
          return { deleted: true, id: "reviewer", revertedToBuiltin: false };
        }
        if (path === "/api/metis/runtime/permissions") {
          return { baseline: DEFAULT_GLOBAL_PERMISSION_BASELINE };
        }
        if (path.startsWith("/api/metis/runtime/env-settings")) {
          return sampleEnv;
        }
        if (path.startsWith("/api/metis/sessions/grants") && method === "GET") {
          return { sessionId: "s-1", grants: [sampleGrant] };
        }
        if (path === "/api/metis/sessions/grants" && method === "POST") {
          return { sessionId: "s-1", grant: sampleGrant, grants: [sampleGrant] };
        }
        if (path.startsWith("/api/metis/sessions/grants") && method === "DELETE") {
          return { sessionId: "s-1", revoked: true, grants: [] };
        }
        throw new Error(`HTTP 404 {"code":"NOT_FOUND","error":"Not found: ${path}"}`);
      },
    });
    const legacyFake = createFakeHandle("legacy-node");

    const handles = new Map<string, MetisNodeHandle>([
      ["local", onlineFake.handle],
      ["legacy-node", legacyFake.handle],
    ]);
    const pool: NodeConnectionPoolLike = {
      async connectNode(config: NodeConnectionConfig) {
        const hit = handles.get(config.nodeId);
        assert.ok(hit);
        return hit;
      },
      getNode: (id) => handles.get(id),
      listNodeIds: () => [...handles.keys()],
      async disconnectNode() {},
      async dispose() {},
    };
    const nodes: DesktopNodeItem[] = [
      {
        id: "local",
        name: "local",
        kind: "local-private",
        status: "online",
        baseUrl: "http://127.0.0.1:4781",
        authenticatedUrl: "http://127.0.0.1:4781/?token=t",
      },
      {
        id: "legacy-node",
        name: "legacy",
        kind: "direct",
        status: "online",
        baseUrl: "http://127.0.0.1:4782",
        authenticatedUrl: "http://127.0.0.1:4782/?token=t",
      },
    ];
    const snapshot: DesktopSnapshot = {
      deviceId: cfg.deviceId,
      deviceLabel: cfg.deviceLabel,
      publicKeyPem: cfg.publicKeyPem,
      hubConnected: false,
      nodes,
    };

    const adapter = createNodeRpcAdapter({
      getNodes: () => nodes,
      getConfig: () => cfg,
      pool,
    });
    const handlers = new Map<
      string,
      (_e: unknown, ...args: unknown[]) => unknown
    >();
    const ipcMain: NativeIpcMain = {
      handle(channel, listener) {
        handlers.set(channel, listener);
      },
      removeHandler(channel) {
        handlers.delete(channel);
      },
    };
    const ipc = registerNativeIpc({
      ipcMain,
      configStore,
      getSnapshot: () => snapshot,
      refreshNodes: async () => {},
      reconnectNode: async () => {},
      nodeRpc: adapter,
    });
    const invoke = async <T = unknown>(
      channel: string,
      payload?: unknown,
    ): Promise<{ ok: boolean; data?: T; code?: string; error?: string }> => {
      const fn = handlers.get(channel);
      assert.ok(fn, `missing IPC handler for ${channel}`);
      return (await fn({}, payload)) as {
        ok: boolean;
        data?: T;
        code?: string;
        error?: string;
      };
    };

    // Sessions create forwards roleId & onAsk
    const createRes = await invoke(METIS_IPC_CHANNELS.sessionsCreate, {
      nodeId: "local",
      cwd: "/repo/metis",
      roleId: "reviewer",
      onAsk: "deny",
    });
    assert.equal(createRes.ok, true);
    assert.equal(
      (calls.at(-1)?.body as Record<string, unknown>).roleId,
      "reviewer",
    );
    assert.equal(
      (calls.at(-1)?.body as Record<string, unknown>).onAsk,
      "deny",
    );

    // Invalid onAsk rejected cleanly
    const badOnAsk = await invoke(METIS_IPC_CHANNELS.sessionsCreate, {
      nodeId: "local",
      onAsk: "bogus",
    });
    assert.equal(badOnAsk.ok, false);
    assert.equal(badOnAsk.code, "INVALID_REQUEST");

    // All 11 runtime channels succeed on modern node
    const listRoles = await invoke<{ roles: MetisRoleSpec[] }>(
      METIS_IPC_CHANNELS.runtimeRolesList,
      { nodeId: "local" },
    );
    assert.equal(listRoles.ok, true);
    assert.equal(listRoles.data?.roles[0]?.id, "reviewer");

    assert.equal(
      (await invoke(METIS_IPC_CHANNELS.runtimeRoleGet, { nodeId: "local", id: "reviewer" })).ok,
      true,
    );
    assert.equal(
      (await invoke(METIS_IPC_CHANNELS.runtimeRoleSave, { nodeId: "local", spec: sampleRole })).ok,
      true,
    );
    assert.equal(
      (await invoke(METIS_IPC_CHANNELS.runtimeRoleDelete, { nodeId: "local", id: "reviewer" })).ok,
      true,
    );
    assert.equal(
      (await invoke(METIS_IPC_CHANNELS.runtimePermissionsGet, { nodeId: "local" })).ok,
      true,
    );
    assert.equal(
      (
        await invoke(METIS_IPC_CHANNELS.runtimePermissionsSave, {
          nodeId: "local",
          baseline: DEFAULT_GLOBAL_PERMISSION_BASELINE,
        })
      ).ok,
      true,
    );
    assert.equal(
      (await invoke(METIS_IPC_CHANNELS.runtimeEnvSettingsGet, { nodeId: "local" })).ok,
      true,
    );
    assert.equal(
      (
        await invoke(METIS_IPC_CHANNELS.runtimeEnvSettingsSave, {
          nodeId: "local",
          shell: "/bin/zsh",
          direnv: { enabled: true },
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await invoke(METIS_IPC_CHANNELS.runtimeSessionGrantsList, {
          nodeId: "local",
          sessionId: "s-1",
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await invoke(METIS_IPC_CHANNELS.runtimeSessionGrantAdd, {
          nodeId: "local",
          sessionId: "s-1",
          grant: {
            capability: "terminal.exec",
            scopeKey: "terminal.exec:pnpm test",
            label: "允许 pnpm test",
          },
        })
      ).ok,
      true,
    );

    // Grant DSH local approval cache on s-1, then revoke via runtime:sessionGrantRevoke
    const firstApproval = onlineFake.triggerWaterfall(
      "approval/request",
      { callId: "dsh-ap-1", toolName: "bash", command: "ls" },
      { agentId: "s-1" },
    );
    await invoke(METIS_IPC_CHANNELS.attentionRespondApproval, {
      nodeId: "local",
      sessionId: "s-1",
      approvalId: "dsh-ap-1",
      decision: "allow_session",
      rememberSession: true,
    });
    assert.equal(await firstApproval, "allowed-once");

    const revokeRes = await invoke(METIS_IPC_CHANNELS.runtimeSessionGrantRevoke, {
      nodeId: "local",
      sessionId: "s-1",
      grantId: "g-1",
    });
    assert.equal(revokeRes.ok, true);

    // After revoke, DSH waterfall MUST prompt again instead of auto-approving!
    let promptedAfterRevoke = false;
    const secondApproval = onlineFake.triggerWaterfall(
      "approval/request",
      { callId: "dsh-ap-2", toolName: "bash", command: "ls" },
      { agentId: "s-1" },
    );
    const respondSecond = await invoke<{ resolved: boolean }>(
      METIS_IPC_CHANNELS.attentionRespondApproval,
      {
        nodeId: "local",
        sessionId: "s-1",
        approvalId: "dsh-ap-2",
        decision: "deny",
      },
    );
    promptedAfterRevoke = respondSecond.data?.resolved === true;
    assert.equal(promptedAfterRevoke, true);
    assert.equal(await secondApproval, "rejected");

    // Legacy 404 degradation on older remote node
    const legacyRoles = await invoke<{ roles: unknown[]; supported?: boolean }>(
      METIS_IPC_CHANNELS.runtimeRolesList,
      { nodeId: "legacy-node" },
    );
    assert.equal(legacyRoles.ok, true);
    assert.equal(legacyRoles.data?.supported, false);
    assert.deepEqual(legacyRoles.data?.roles, []);

    const legacyEnv = await invoke<{ supported?: boolean }>(
      METIS_IPC_CHANNELS.runtimeEnvSettingsGet,
      { nodeId: "legacy-node" },
    );
    assert.equal(legacyEnv.ok, true);
    assert.equal(legacyEnv.data?.supported, false);

    ipc.dispose();
    await adapter.dispose();
  } finally {
    safeRemoveTree(metisHome);
  }
});

test("Renderer strict diff approval card, approval payload normalization, and Settings tabs contain zero banned jargon", async () => {
  const normalized = normalizeApprovalPayload("local-mac", "s-1", {
    approvalId: "ap-strict",
    toolName: "config_propose",
    strict: true,
    capability: "metis.config",
    diffPreview: "--- a/roles/reviewer.md\n+++ b/roles/reviewer.md\n@@ -1 +1 @@\n-sandbox: read-only\n+sandbox: unrestricted",
    reason: "[ask_strict] 修改角色权限须严格确认",
  });
  assert.ok(normalized);
  assert.equal(normalized!.strict, true);
  assert.equal(normalized!.riskLevel, "destructive");
  assert.equal(normalized!.capability, "metis.config");
  assert.ok(normalized!.diffPreview?.includes("+sandbox: unrestricted"));

  const bridge = createMockBridge("normal");
  const snap = await bridge.getSnapshot();

  const dockHtml = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(
        MetisBridgeContext.Provider,
        { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
        React.createElement(BottomDock, {
          approval: normalized!,
          onResolveApproval: async () => true,
          onAnswerQuestion: async () => true,
        }),
      ),
    ),
  );
  assert.ok(dockHtml.includes('data-testid="approval-strict-badge"'));
  assert.ok(dockHtml.includes("严格确认"));
  assert.ok(dockHtml.includes('data-testid="approval-diff-preview"'));
  assert.equal(
    dockHtml.includes("本会话允许"),
    false,
    "strict approval must hide 本会话允许 button",
  );

  const rolesHtml = renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
      React.createElement(SettingsRolesTab, {
        snapshot: snap,
        nodeId: "local",
        onChangeNodeId: () => {},
      }),
    ),
  );
  const envHtml = renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
      React.createElement(SettingsEnvironmentTab, {
        snapshot: snap,
        nodeId: "local",
        onChangeNodeId: () => {},
      }),
    ),
  );
  assert.ok(rolesHtml.includes("默认编码角色"));
  assert.ok(rolesHtml.includes("规划调度角色"));
  assert.ok(rolesHtml.includes("只读代码探索角色"));
  assert.ok(rolesHtml.includes("生图专员"));
  assert.ok(rolesHtml.includes("全局权限基线"));
  assert.ok(rolesHtml.includes('data-testid="baseline-protected-redline-badge"'));
  assert.ok(rolesHtml.includes("安全红线"));
  assert.ok(envHtml.includes("Shell 配置"));
  assert.ok(envHtml.includes("direnv 动态环境"));

  const BANNED = [
    "账本",
    "制品",
    "work_mutate",
    "work_query",
    "work_recall",
    "work_signal",
    "意图性摩擦",
    "强推",
  ];
  for (const term of BANNED) {
    assert.equal(rolesHtml.includes(term), false, `SettingsRolesTab leaked ${term}`);
    assert.equal(envHtml.includes(term), false, `SettingsEnvironmentTab leaked ${term}`);
    assert.equal(dockHtml.includes(term), false, `BottomDock leaked ${term}`);
  }
});

test("M1: SettingsRolesTab preserves unedited match predicates, hidden role fields, and extra capabilities (mcp:*)", () => {
  // 1. Preserve unedited match predicates across round-trip editing
  const richRule: MetisPermissionRule = {
    capability: "web.search",
    effect: "allow",
    match: {
      scope: "workspace",
      domains: ["example.com", "docs.metis.dev"],
      network: "allow",
      background: false,
      maxTimeoutMs: 15_000,
      readOnlyHint: true,
      destructiveHint: false,
    },
    reason: "Allow workspace web docs lookup",
  };
  const row = ruleToEditableRow(richRule, 0);
  const roundTripped = editableRowToRule({
    ...row,
    reason: "Updated reason only",
  });
  assert.deepEqual(roundTripped, {
    capability: "web.search",
    effect: "allow",
    match: {
      scope: "workspace",
      domains: ["example.com", "docs.metis.dev"],
      network: "allow",
      background: false,
      maxTimeoutMs: 15_000,
      readOnlyHint: true,
      destructiveHint: false,
    },
    reason: "Updated reason only",
  });

  // Preserve excludePaths + scope while editing paths, and preserve MCP predicates
  const pathRule: MetisPermissionRule = {
    capability: "fs.write",
    effect: "deny",
    match: {
      scope: "workspace",
      paths: ["**/.env"],
      excludePaths: ["**/.env.example"],
    },
  };
  const editedPathRule = editableRowToRule({
    ...ruleToEditableRow(pathRule, 1),
    patternText: "**/.env, **/.env.*",
  });
  assert.deepEqual(editedPathRule.match, {
    scope: "workspace",
    paths: ["**/.env", "**/.env.*"],
    excludePaths: ["**/.env.example"],
  });

  const mcpRule: MetisPermissionRule = {
    capability: "mcp:github",
    effect: "ask",
    match: {
      mcpServers: ["github"],
      mcpTools: ["create_issue"],
      destructiveHint: true,
    },
  };
  const mcpRow = ruleToEditableRow(mcpRule, 2);
  assert.equal(mcpRow.capability, "mcp:github");
  assert.deepEqual(editableRowToRule(mcpRow), mcpRule);

  // Extra capabilities are preserved in <select> options instead of rewriting to fs.read
  assert.ok(ALL_RULE_CAPABILITIES.some((c) => c.id === "ui.ask_user"));
  assert.ok(ALL_RULE_CAPABILITIES.some((c) => c.id === "ui.steps"));
  assert.ok(ALL_RULE_CAPABILITIES.some((c) => c.id === "work.signal"));
  const mcpOptions = getCapabilityOptionsForRule("mcp:github");
  assert.ok(
    mcpOptions.some((c) => c.id === "mcp:github"),
    "mcp:github must be present in rule capability select options",
  );

  // 2. Preserve hidden role fields across roleToDraft -> draftToRoleSpec
  const fullRole: MetisRoleSpec = {
    schemaVersion: 1,
    id: "custom-lead",
    name: "自定义主程",
    description: "带完整隐藏字段的角色",
    source: "user",
    capabilities: ["fs.read", "fs.write", "agents.delegate", "mcp:github"],
    permissions: {
      sandbox: "workspace-write",
      onAsk: "prompt",
      defaults: {
        "fs.read": "allow",
        "fs.write": "ask",
      },
      rules: [richRule, mcpRule],
    },
    delegation: {
      allow: ["*"],
      maxDepth: 2,
      allowedSubagents: ["explorer", "image-gen"],
      maxChildren: 4,
      interaction: "continuable",
    },
    runtime: {
      engineAffinity: "acp:agy",
      preferredModel: "claude-sonnet-4-6",
      effort: "high",
      excludeEngineDefaults: true,
      workRole: "execute",
    },
    promptOverlays: {
      "acp:agy": "Prefer native browser tool when inspecting pages.",
    },
    prompt: "Lead carefully.",
  };

  const editDraft = roleToDraft(fullRole, "edit");
  const savedUnchanged = draftToRoleSpec({
    ...editDraft,
    name: "自定义主程 v2",
  });
  // Must pass strict protocol validation
  parseMetisRoleSpec(savedUnchanged);
  assert.equal(savedUnchanged.name, "自定义主程 v2");
  assert.deepEqual(savedUnchanged.capabilities, fullRole.capabilities);
  assert.deepEqual(savedUnchanged.permissions.defaults, {
    "fs.read": "allow",
    "fs.write": "ask",
  });
  assert.deepEqual(savedUnchanged.permissions.rules, [richRule, mcpRule]);
  assert.deepEqual(savedUnchanged.delegation, {
    allow: ["*"],
    maxDepth: 2,
    allowedSubagents: ["explorer", "image-gen"],
    maxChildren: 4,
    interaction: "continuable",
  });
  assert.deepEqual(savedUnchanged.runtime, {
    engineAffinity: "acp:agy",
    preferredModel: "claude-sonnet-4-6",
    effort: "high",
    excludeEngineDefaults: true,
    workRole: "execute",
  });
  assert.deepEqual(savedUnchanged.promptOverlays, {
    "acp:agy": "Prefer native browser tool when inspecting pages.",
  });

  // Editing delegationAllow to explicit role list keeps allowedSubagents synced cleanly
  const savedEditedAllow = draftToRoleSpec({
    ...editDraft,
    delegationAllow: "planner, explorer",
  });
  parseMetisRoleSpec(savedEditedAllow);
  assert.deepEqual(savedEditedAllow.delegation?.allow, ["planner", "explorer"]);
  assert.deepEqual(savedEditedAllow.delegation?.allowedSubagents, [
    "planner",
    "explorer",
  ]);
  assert.equal(savedEditedAllow.delegation?.maxChildren, 4);
  assert.equal(savedEditedAllow.delegation?.interaction, "continuable");
});

test("M2: DEFAULT_MOCK_ROLES matches canonical built-in roles (default, planner, explorer, image-gen)", () => {
  assert.deepEqual(
    DEFAULT_MOCK_ROLES.map((r) => r.id),
    ["default", "planner", "explorer", "image-gen"],
  );
  for (const role of DEFAULT_MOCK_ROLES) {
    parseMetisRoleSpec(role);
  }
  const defaultRole = DEFAULT_MOCK_ROLES.find((r) => r.id === "default")!;
  assert.ok(
    defaultRole.capabilities.includes("metis.config"),
    "default built-in role must include metis.config capability",
  );
  const plannerRole = DEFAULT_MOCK_ROLES.find((r) => r.id === "planner")!;
  assert.equal(plannerRole.permissions.sandbox, "read-only");
  assert.deepEqual(plannerRole.delegation?.allowedSubagents, [
    "explorer",
    "image-gen",
  ]);
  const explorerRole = DEFAULT_MOCK_ROLES.find((r) => r.id === "explorer")!;
  assert.equal(explorerRole.permissions.sandbox, "read-only");
  const imageGenRole = DEFAULT_MOCK_ROLES.find((r) => r.id === "image-gen")!;
  assert.equal(imageGenRole.runtime?.engineAffinity, "acp:agy");
  assert.equal(imageGenRole.runtime?.excludeEngineDefaults, true);
});

test("M6: InlineImageArtifactCard and AssistantArtifactsBar block image/svg+xml while permitting safe raster MIMEs", () => {
  assert.equal(isSafeInlineRasterImageMime("image/png"), true);
  assert.equal(isSafeInlineRasterImageMime("IMAGE/JPEG; charset=utf-8"), true);
  assert.equal(isSafeInlineRasterImageMime("image/jpg"), true);
  assert.equal(isSafeInlineRasterImageMime("image/webp"), true);
  assert.equal(isSafeInlineRasterImageMime("image/gif"), true);
  assert.equal(isSafeInlineRasterImageMime("image/avif"), true);

  assert.equal(isSafeInlineRasterImageMime("image/svg+xml"), false);
  assert.equal(
    isSafeInlineRasterImageMime("IMAGE/SVG+XML; charset=utf-8"),
    false,
  );
  assert.equal(isSafeInlineRasterImageMime("text/html"), false);
  assert.equal(isSafeInlineRasterImageMime("application/javascript"), false);
  assert.equal(isSafeInlineRasterImageMime(undefined), false);
  assert.equal(isSafeInlineRasterImageMime(""), false);

  const svgArtifact: MetisSessionArtifact = {
    id: "art-svg-1",
    name: "diagram.svg",
    title: "Architecture Diagram",
    relativePath: ".metis/artifacts/diagram.svg",
    kind: "image",
    mimeType: "image/svg+xml",
    bytes: 512,
    revision: 1,
    source: "tool",
    createdAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
  };
  const cardHtml = renderToStaticMarkup(
    React.createElement(InlineImageArtifactCard, {
      sessionId: "s-1",
      artifact: svgArtifact,
    }),
  );
  assert.ok(cardHtml.includes('data-testid="assistant-artifact-pill"'));
  assert.equal(cardHtml.includes("<img"), false);
  assert.equal(cardHtml.includes("data:image/svg+xml"), false);

  const barHtml = renderToStaticMarkup(
    React.createElement(AssistantArtifactsBar, {
      sessionId: "s-1",
      artifacts: [svgArtifact],
    }),
  );
  assert.ok(barHtml.includes('data-testid="assistant-artifact-pill"'));
  assert.equal(barHtml.includes('data-testid="assistant-artifact-image-card"'), false);
  assert.equal(barHtml.includes("<img"), false);
});

test("C5: isProtectedConfigRedlineRule detects metis.config write redlines accurately", () => {
  assert.equal(
    isProtectedConfigRedlineRule({
      capability: "metis.config",
      effect: "ask_strict",
      match: { configOps: ["write_role", "write_permissions", "write_env"] },
    }),
    true,
  );
  assert.equal(
    isProtectedConfigRedlineRule({
      capability: "metis.config",
      effect: "deny",
      match: { configOps: ["write_permissions"] },
    }),
    true,
  );
  assert.equal(
    isProtectedConfigRedlineRule({
      capability: "metis.config",
      effect: "ask_strict",
    }),
    true,
  );
  assert.equal(
    isProtectedConfigRedlineRule({
      capability: "metis.config",
      effect: "ask_strict",
      match: { configOps: ["*"] },
    }),
    true,
  );
  // Non-protected: downgraded effect, read-only op, or other capability
  assert.equal(
    isProtectedConfigRedlineRule({
      capability: "metis.config",
      effect: "ask",
      match: { configOps: ["write_role"] },
    }),
    false,
  );
  assert.equal(
    isProtectedConfigRedlineRule({
      capability: "metis.config",
      effect: "allow",
      match: { configOps: ["write_role"] },
    }),
    false,
  );
  assert.equal(
    isProtectedConfigRedlineRule({
      capability: "metis.config",
      effect: "ask_strict",
      match: { configOps: ["read_role"] },
    }),
    false,
  );
  assert.equal(
    isProtectedConfigRedlineRule({
      capability: "terminal.exec",
      effect: "deny",
      match: { commands: ["rm -rf /"] },
    }),
    false,
  );
});
