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
  buildEngineOptions,
  draftToRoleSpec,
  editableRowToRule,
  formatRoleOriginLabel,
  getCapabilityOptionsForRule,
  getRoleOriginKind,
  isProtectedConfigRedlineRule,
  roleToDraft,
  ruleToEditableRow,
} = await import("../renderer/components/SettingsRolesTab.tsx");
const { SettingsEnvironmentTab } = await import(
  "../renderer/components/SettingsEnvironmentTab.tsx"
);
const {
  PermissionRuleList,
  getEssentialConfigRedlineKeys,
  isEssentialConfigRedlineRow,
} = await import("../renderer/components/PermissionRuleList.tsx");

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
  assert.ok(rolesHtml.includes("任务编排"));
  assert.ok(rolesHtml.includes("架构规划"));
  assert.ok(rolesHtml.includes("执行子代理"));
  assert.ok(rolesHtml.includes("探索调研员"));
  assert.ok(rolesHtml.includes("对抗审查顾问"));
  assert.equal(rolesHtml.includes('data-testid="settings-role-card-chief"'), false);
  assert.equal(rolesHtml.includes("生图专员"), false);
  assert.equal(rolesHtml.includes("image-gen"), false);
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

test("M2: DEFAULT_MOCK_ROLES matches the 5 canonical backend-agnostic built-in roles", () => {
  assert.deepEqual(
    DEFAULT_MOCK_ROLES.map((r) => r.id),
    ["orchestrator", "planner", "worker", "explorer", "reviewer"],
  );
  for (const role of DEFAULT_MOCK_ROLES) {
    parseMetisRoleSpec(role);
    assert.equal(
      role.runtime?.engineAffinity,
      undefined,
      `built-in role "${role.id}" must remain backend-agnostic (zero engineAffinity)`,
    );
  }
  assert.equal(
    DEFAULT_MOCK_ROLES.some((r) => r.id === "image-gen"),
    false,
    "image-gen must NOT be present in canonical built-in roles",
  );

  const defaultRole = DEFAULT_MOCK_ROLES.find((r) => r.id === "orchestrator")!;
  assert.equal(defaultRole.isDefault, true);
  assert.ok(
    defaultRole.capabilities.includes("metis.config"),
    "orchestrator built-in role must include metis.config capability",
  );
  assert.deepEqual(defaultRole.delegation?.allow, ["*"]);
  assert.equal(defaultRole.delegation?.allowedSubagents, undefined);
  assert.equal(defaultRole.delegation?.maxDepth, 2);

  const plannerRole = DEFAULT_MOCK_ROLES.find((r) => r.id === "planner")!;
  assert.equal(plannerRole.permissions.sandbox, "read-only");
  assert.equal(
    plannerRole.capabilities.includes("fs.write"),
    false,
    "planner built-in role must NOT include workspace fs.write capability",
  );
  assert.equal(
    plannerRole.permissions.rules?.some(
      (rule) =>
        rule.effect === "allow" &&
        rule.match?.paths?.some((p) => p.includes(".metis")),
    ),
    false,
    "planner built-in role must NOT allow writing .metis/** workspace paths",
  );
  assert.deepEqual(plannerRole.delegation?.allow, ["explorer", "reviewer"]);

  const workerRole = DEFAULT_MOCK_ROLES.find((r) => r.id === "worker")!;
  assert.equal(workerRole.permissions.sandbox, "workspace-write");
  assert.deepEqual(workerRole.delegation?.allow, []);

  const explorerRole = DEFAULT_MOCK_ROLES.find((r) => r.id === "explorer")!;
  assert.equal(explorerRole.permissions.sandbox, "read-only");
  assert.equal(explorerRole.permissions.onAsk, "deny");

  const reviewerRole = DEFAULT_MOCK_ROLES.find((r) => r.id === "reviewer")!;
  assert.equal(reviewerRole.permissions.sandbox, "read-only");
  assert.equal(reviewerRole.permissions.onAsk, "deny");
  assert.equal(reviewerRole.delegation?.interaction, "one_shot");
});

test("R2-B: 3-state role origin detection, built-in inspect/override/reset UI, and zero hardcoded acp:agy", async () => {
  // 1. 3-state origin detection
  assert.equal(getRoleOriginKind({ source: "builtin" }), "builtin");
  assert.equal(formatRoleOriginLabel("builtin"), "内置");
  assert.equal(
    getRoleOriginKind({ source: "user", overridesBuiltin: true }),
    "builtin-override",
  );
  assert.equal(formatRoleOriginLabel("builtin-override"), "内置 · 已自定义");
  assert.equal(getRoleOriginKind({ source: "user" }), "user");
  assert.equal(formatRoleOriginLabel("user"), "自定义");

  // 2. Engine affinity options contain ZERO hardcoded acp:agy when node reports no external engines
  const emptyNodeEngines = buildEngineOptions([], "");
  assert.deepEqual(
    emptyNodeEngines.map((e) => e.id),
    ["", "dsh"],
  );
  assert.equal(
    emptyNodeEngines.some((e) => e.id === "acp:agy"),
    false,
    "must NEVER hardcode acp:agy when node externalEnginesByNode is empty",
  );
  const passThroughEngines = buildEngineOptions([], "acp:custom-cli");
  assert.ok(passThroughEngines.some((e) => e.id === "acp:custom-cli"));

  // 3. Built-in override preservation vs clone isolation in draftToRoleSpec
  const plannerBuiltin = DEFAULT_MOCK_ROLES.find((r) => r.id === "planner")!;
  const overrideSpec = draftToRoleSpec(roleToDraft(plannerBuiltin, "edit"));
  parseMetisRoleSpec(overrideSpec);
  assert.equal(overrideSpec.overridesBuiltin, true);
  assert.equal(overrideSpec.source, "user");

  const clonedSpec = draftToRoleSpec(roleToDraft(plannerBuiltin, "create"));
  parseMetisRoleSpec(clonedSpec);
  assert.equal(clonedSpec.overridesBuiltin, undefined);
  assert.equal(clonedSpec.id, "planner-custom");

  // 4. SSR inspect view for unmodified built-in role
  const bridge = createMockBridge("normal");
  const snap = await bridge.getSnapshot();
  const inspectBuiltinHtml = renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
      React.createElement(SettingsRolesTab, {
        snapshot: snap,
        nodeId: "local",
        onChangeNodeId: () => {},
        initialExpandedRoleId: "planner",
      }),
    ),
  );
  assert.ok(inspectBuiltinHtml.includes('data-testid="role-inspect-planner"'));
  assert.ok(inspectBuiltinHtml.includes("内置默认定义"));
  assert.ok(inspectBuiltinHtml.includes("克隆副本"));
  assert.ok(inspectBuiltinHtml.includes("自定义覆盖"));
  assert.ok(inspectBuiltinHtml.includes('data-testid="role-prompt-toggle-planner"'));
  assert.equal(
    inspectBuiltinHtml.includes('data-testid="role-reset-builtin-btn"'),
    false,
  );

  // 5. SSR inspect view for overridden built-in role (source: "user", overridesBuiltin: true)
  const overriddenSnap = structuredClone(snap);
  overriddenSnap.rolesByNode = {
    ...overriddenSnap.rolesByNode,
    local: (overriddenSnap.rolesByNode?.local ?? []).map((r) =>
      r.id === "planner"
        ? { ...r, source: "user" as const, overridesBuiltin: true }
        : r,
    ),
  };
  const inspectOverrideHtml = renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      {
        value: {
          bridge,
          snapshot: overriddenSnap,
          theme: "dark",
          setTheme: () => {},
        },
      },
      React.createElement(SettingsRolesTab, {
        snapshot: overriddenSnap,
        nodeId: "local",
        onChangeNodeId: () => {},
        initialExpandedRoleId: "planner",
      }),
    ),
  );
  assert.ok(inspectOverrideHtml.includes("完整覆写"));
  assert.ok(
    inspectOverrideHtml.includes('data-testid="role-convert-patch-btn"'),
  );
  assert.ok(
    inspectOverrideHtml.includes('data-testid="role-reset-builtin-btn"'),
  );
  assert.ok(inspectOverrideHtml.includes("恢复默认"));

  // 6. SSR inline edit/override view with empty externalEnginesByNode:
  //    defaults to incremental override (promptAppend), ZERO hardcoded acp:agy, ZERO <datalist>, ZERO OS checkboxes
  const noEngineSnap = structuredClone(snap);
  noEngineSnap.externalEnginesByNode = { local: [] };
  const editHtml = renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      {
        value: {
          bridge,
          snapshot: noEngineSnap,
          theme: "dark",
          setTheme: () => {},
        },
      },
      React.createElement(SettingsRolesTab, {
        snapshot: noEngineSnap,
        nodeId: "local",
        onChangeNodeId: () => {},
        initialExpandedRoleId: "orchestrator",
        initialEditingRoleId: "orchestrator",
      }),
    ),
  );
  assert.ok(editHtml.includes('data-testid="role-editor-form"'));
  assert.ok(editHtml.includes('data-testid="role-builtin-override-hint"'));
  assert.ok(editHtml.includes('data-testid="role-prompt-append-input"'));
  assert.ok(editHtml.includes("增量覆写模式"));
  assert.ok(editHtml.includes("保存覆盖"));
  assert.ok(editHtml.includes('data-testid="role-preferred-model-orchestrator"'));
  assert.ok(editHtml.includes('role="combobox"'));
  assert.equal(editHtml.includes("<select"), false);
  assert.ok(editHtml.includes('data-testid="role-archetype-select"'));
  assert.ok(editHtml.includes('data-testid="role-archetype-stage-badge"'));
  assert.equal(editHtml.includes("Work 角色"), false);
  assert.equal(editHtml.includes("acp:agy"), false);
  assert.equal(editHtml.includes("<datalist"), false);
  assert.equal(editHtml.includes('type="checkbox"'), false);

  // 7. Heterogeneous reviewer model family hint appears on reviewer inspect when same family/default
  const reviewerInspectHtml = renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      {
        value: {
          bridge,
          snapshot: snap,
          theme: "dark",
          setTheme: () => {},
        },
      },
      React.createElement(SettingsRolesTab, {
        snapshot: snap,
        nodeId: "local",
        onChangeNodeId: () => {},
        initialExpandedRoleId: "reviewer",
      }),
    ),
  );
  assert.ok(reviewerInspectHtml.includes('data-testid="reviewer-heterogeneous-hint"'));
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
      match: { configOps: ["write_role", "write_permissions", "write_env", "write_skill"] },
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

test("M2: mock-bridge saveRole/deleteRole maintains overridesBuiltin parity even before listRoles", async () => {
  const bridge = createMockBridge("normal");
  const freshNodeId = "node-fresh-parity";
  const plannerBuiltin = DEFAULT_MOCK_ROLES.find((r) => r.id === "planner")!;

  // Deleting an unmodified built-in before listRoles is rejected
  const delUnmodified = await bridge.deleteRole!(freshNodeId, "planner");
  assert.equal(delUnmodified.ok, false);
  assert.match(delUnmodified.error ?? "", /unmodified built-in/i);

  // Deleting an unknown role is rejected
  const delUnknown = await bridge.deleteRole!(freshNodeId, "no-such-role");
  assert.equal(delUnknown.ok, false);
  assert.match(delUnknown.error ?? "", /not found/i);

  // Saving an override of a built-in derives overridesBuiltin: true even if omitted by caller
  const saveOverride = await bridge.saveRole!(freshNodeId, {
    spec: {
      ...plannerBuiltin,
      name: "规划覆写",
      overridesBuiltin: undefined,
    },
  });
  assert.equal(saveOverride.ok, true);
  assert.equal(saveOverride.role?.source, "user");
  assert.equal(saveOverride.role?.overridesBuiltin, true);
  assert.equal(saveOverride.role?.name, "规划覆写");

  // Saving a custom role strips spoofed overridesBuiltin: true
  const customSpec: MetisRoleSpec = {
    schemaVersion: 1,
    id: "spoof-custom-role",
    name: "伪造自定义",
    description: "测试剥离 overridesBuiltin",
    source: "user",
    overridesBuiltin: true,
    capabilities: ["fs.read"],
    permissions: { sandbox: "read-only", onAsk: "deny" },
    prompt: "Custom prompt.",
  };
  const saveCustom = await bridge.saveRole!(freshNodeId, { spec: customSpec });
  assert.equal(saveCustom.ok, true);
  assert.equal(saveCustom.role?.source, "user");
  assert.equal(saveCustom.role?.overridesBuiltin, undefined);

  const listedAfterSave = await bridge.listRoles!(freshNodeId);
  assert.equal(listedAfterSave.ok, true);
  const listedPlanner = listedAfterSave.roles.find((r) => r.id === "planner");
  assert.equal(listedPlanner?.source, "user");
  assert.equal(listedPlanner?.overridesBuiltin, true);
  const listedCustom = listedAfterSave.roles.find(
    (r) => r.id === "spoof-custom-role",
  );
  assert.equal(listedCustom?.source, "user");
  assert.equal(listedCustom?.overridesBuiltin, undefined);

  // Deleting the overridden built-in reverts cleanly to default built-in (no overridesBuiltin)
  const revertRes = await bridge.deleteRole!(freshNodeId, "planner");
  assert.deepEqual(revertRes, {
    ok: true,
    id: "planner",
    revertedToBuiltin: true,
  });
  const afterRevert = await bridge.listRoles!(freshNodeId);
  const revertedPlanner = afterRevert.roles.find((r) => r.id === "planner");
  assert.equal(revertedPlanner?.source, "builtin");
  assert.equal(revertedPlanner?.overridesBuiltin, undefined);
  assert.equal(revertedPlanner?.name, plannerBuiltin.name);

  // Deleting the now-reverted built-in rejects again
  const delAfterRevert = await bridge.deleteRole!(freshNodeId, "planner");
  assert.equal(delAfterRevert.ok, false);

  // Deleting the custom role removes it cleanly
  const delCustom = await bridge.deleteRole!(freshNodeId, "spoof-custom-role");
  assert.deepEqual(delCustom, {
    ok: true,
    id: "spoof-custom-role",
    revertedToBuiltin: false,
  });
  const afterDelCustom = await bridge.listRoles!(freshNodeId);
  assert.equal(
    afterDelCustom.roles.some((r) => r.id === "spoof-custom-role"),
    false,
  );
});

test("m1: PermissionRuleList locks only essential covering metis.config write redline rows", () => {
  const defaultBaselineRows = DEFAULT_GLOBAL_PERMISSION_BASELINE.rules.map(
    (rule, idx) =>
      ruleToEditableRow(rule, idx, { lockProtectedConfigRedline: true }),
  );
  const soleConfigRow = defaultBaselineRows.find(
    (r) => r.capability === "metis.config",
  )!;
  assert.ok(soleConfigRow);

  // 1. Sole covering metis.config write redline IS essential and locked
  assert.equal(
    isEssentialConfigRedlineRow(defaultBaselineRows, soleConfigRow.key),
    true,
  );
  const soleHtml = renderToStaticMarkup(
    React.createElement(PermissionRuleList, {
      rows: defaultBaselineRows,
      showProtectedLock: true,
      emptyText: "empty",
      onUpdate: () => {},
      onRemove: () => {},
    }),
  );
  assert.equal(
    (soleHtml.match(/data-testid="baseline-protected-redline-badge"/g) ?? [])
      .length,
    1,
  );
  assert.equal(
    (soleHtml.match(/data-protected-redline="true"/g) ?? []).length,
    1,
  );

  // 2. Adding a brand-new unsaved metis.config row (empty patternText -> matches all ops)
  //    must NOT lock the newly added row when an existing redline already covers all 3 write ops
  const newBlankConfigRow = {
    key: "base-new-blank",
    capability: "metis.config" as const,
    effect: "ask_strict" as const,
    matchField: "configOps" as const,
    patternText: "",
    reason: "",
  };
  const withBlankSecond = [...defaultBaselineRows, newBlankConfigRow];
  assert.equal(
    isEssentialConfigRedlineRow(withBlankSecond, newBlankConfigRow.key),
    false,
  );
  const blankSecondHtml = renderToStaticMarkup(
    React.createElement(PermissionRuleList, {
      rows: withBlankSecond,
      showProtectedLock: true,
      autoExpandKey: newBlankConfigRow.key,
      emptyText: "empty",
      onUpdate: () => {},
      onRemove: () => {},
    }),
  );
  assert.equal(
    blankSecondHtml.includes('data-protected-redline="true"'),
    false,
    "redundant covering rows remain editable so new metis.config row can be scoped or deleted",
  );

  // 3. Adding a narrower redundant metis.config row (only write_env) keeps the sole full redline locked
  //    while leaving the newly added redundant row unlocked
  const narrowExtraRow = {
    key: "base-new-write-env",
    capability: "metis.config" as const,
    effect: "deny" as const,
    matchField: "configOps" as const,
    patternText: "write_env",
    reason: "extra deny for env",
  };
  const withNarrowSecond = [...defaultBaselineRows, narrowExtraRow];
  assert.equal(
    isEssentialConfigRedlineRow(withNarrowSecond, soleConfigRow.key),
    true,
  );
  assert.equal(
    isEssentialConfigRedlineRow(withNarrowSecond, narrowExtraRow.key),
    false,
  );
  const narrowHtml = renderToStaticMarkup(
    React.createElement(PermissionRuleList, {
      rows: withNarrowSecond,
      showProtectedLock: true,
      emptyText: "empty",
      onUpdate: () => {},
      onRemove: () => {},
    }),
  );
  assert.equal(
    (narrowHtml.match(/data-testid="baseline-protected-redline-badge"/g) ?? [])
      .length,
    1,
  );

  // 4. Once the newly added row is scoped to read-only, the original redline is sole cover and locked
  const scopedReadRow = { ...newBlankConfigRow, patternText: "read" };
  const withReadSecond = [...defaultBaselineRows, scopedReadRow];
  assert.equal(
    isEssentialConfigRedlineRow(withReadSecond, soleConfigRow.key),
    true,
  );
  assert.equal(
    isEssentialConfigRedlineRow(withReadSecond, scopedReadRow.key),
    false,
  );

  // 5. Split coverage across two rules locks both essential rules
  const splitRows = [
    {
      key: "split-1",
      capability: "metis.config" as const,
      effect: "ask_strict" as const,
      matchField: "configOps" as const,
      patternText: "write_role, write_permissions",
      reason: "",
    },
    {
      key: "split-2",
      capability: "metis.config" as const,
      effect: "deny" as const,
      matchField: "configOps" as const,
      patternText: "write_env",
      reason: "",
    },
  ];
  assert.deepEqual([...getEssentialConfigRedlineKeys(splitRows)].sort(), [
    "split-1",
    "split-2",
  ]);
});

test("ADR 0013: RunProfileCapsule preset sync, override detection, and incremental mock-bridge patch save", async () => {
  const {
    buildRolePresetSaveInput,
    resolveRolePresetSyncTarget,
    evaluateProfilePresetDiff,
  } = await import("../renderer/components/RunProfileCapsule.tsx");
  const bridge = createMockBridge("normal");
  const snap = await bridge.getSnapshot();
  const models = snap.modelCatalogByNode.local ?? [];
  const codex = models.find((m) => m.id === "gpt-5.4-codex")!;
  const claude = models.find((m) => m.id === "claude-sonnet-4-6")!;
  assert.ok(codex && claude);

  // Save an incremental patch for explorer (model + effort only, inheriting built-in prompt)
  const saved = await bridge.saveRole!("local", {
    patch: {
      schemaVersion: 1,
      id: "explorer",
      extendsBuiltin: true,
      runtime: {
        preferredModel: codex.id,
        effort: "low",
      },
      promptAppend: "Always cite line numbers.",
    },
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.role?.overrideMode, "patch");
  assert.equal(saved.role?.extendsBuiltin, true);
  assert.equal(saved.role?.runtime?.preferredModel, codex.id);
  assert.equal(saved.role?.runtime?.effort, "low");
  assert.equal(
    saved.role?.prompt,
    DEFAULT_MOCK_ROLES.find((r) => r.id === "explorer")!.prompt,
  );

  // Saving a new preset via buildRolePresetSaveInput preserves existing promptAppend and clears stale effort when omitted
  const updated = await bridge.saveRole!(
    "local",
    buildRolePresetSaveInput(saved.role!, { preferredModel: claude.id }),
  );
  assert.equal(updated.ok, true);
  assert.equal(updated.role?.overrideMode, "patch");
  assert.equal(updated.role?.promptAppend, "Always cite line numbers.");
  assert.equal(updated.role?.runtime?.preferredModel, claude.id);
  assert.equal(updated.role?.runtime?.effort, undefined);

  // Role preset sync resolves codex + low effort cleanly
  const syncTarget = resolveRolePresetSyncTarget({
    role: saved.role,
    models,
    activeProvider: claude.provider,
    activeModel: claude.id,
    effortByModel: {},
  });
  assert.deepEqual(syncTarget, {
    provider: codex.provider,
    model: codex.id,
    effort: "low",
  });

  // Override detection spots manual deviation from role preset and computes 1-click reset target
  const diffWhenOverridden = evaluateProfilePresetDiff({
    role: saved.role,
    activeEntry: claude,
    activeEffort: "high",
    models,
    activeProvider: claude.provider,
    effortByModel: {},
  });
  assert.equal(diffWhenOverridden.hasRolePreset, true);
  assert.equal(diffWhenOverridden.isOverridden, true);
  assert.equal(diffWhenOverridden.differsFromSavedPreset, true);
  assert.deepEqual(diffWhenOverridden.resetTarget, {
    provider: codex.provider,
    model: codex.id,
    effort: "low",
  });

  // When matching role preset, isOverridden is false
  const diffWhenMatched = evaluateProfilePresetDiff({
    role: saved.role,
    activeEntry: codex,
    activeEffort: "low",
    models,
    activeProvider: codex.provider,
    effortByModel: {},
  });
  assert.equal(diffWhenMatched.isOverridden, false);
  assert.equal(diffWhenMatched.differsFromSavedPreset, false);
});

test("Role default model applies on New Session, setDraftRole, saveRole, hydration, and createMaterializedSession", async () => {
  const {
    formatRolePresetModelOptionValue,
    resolveRolePreferredModelOptionValue,
    resolveRolePresetSyncTarget,
    syncDraftSessionWithRolePreset,
  } = await import("../renderer/bridge/role-preset-utils.ts");

  const bridge = createMockBridge("normal");
  const snap0 = await bridge.getSnapshot();
  const models = snap0.modelCatalogByNode.local ?? [];
  const codex = models.find((m) => m.id === "gpt-5.4-codex")!;
  const claude = models.find((m) => m.id === "claude-sonnet-4-6")!;
  assert.ok(codex && claude);

  // 1. Configure default model for default role `orchestrator`
  const saveOrch = await bridge.saveRole!("local", {
    patch: {
      schemaVersion: 1,
      id: "orchestrator",
      extendsBuiltin: true,
      runtime: { preferredModel: codex.id, effort: "low" },
    },
  });
  assert.equal(saveOrch.ok, true);

  // 2. Creating a New Session (without explicit roleId) uses `orchestrator`'s configured model & effort
  const draft1 = await bridge.createSession("local", "metis");
  assert.equal(draft1.roleId, "orchestrator");
  assert.equal(draft1.provider, codex.provider);
  assert.equal(draft1.model, codex.id);
  assert.equal(draft1.effort, "low");

  // 3. Manually overriding the draft model does NOT leak into a subsequent New Session for a role with a preset
  await bridge.selectModel("local", claude.provider, claude.id, "high", draft1.id);
  const snapAfterManual = await bridge.getSnapshot();
  assert.equal(snapAfterManual.draftSession?.model, claude.id);
  assert.equal(snapAfterManual.draftSession?.draftModelOverridden, true);

  // Late hydration must NOT overwrite a manually overridden draft
  assert.equal(syncDraftSessionWithRolePreset(snapAfterManual, "local"), false);
  assert.equal(snapAfterManual.draftSession?.model, claude.id);

  // Clicking New Session again still picks the role's configured default model over prevDraft
  const draft2 = await bridge.createSession("local", "metis");
  assert.equal(draft2.provider, codex.provider);
  assert.equal(draft2.model, codex.id);
  assert.equal(draft2.effort, "low");

  // 4. Editing a role's default model while a draft of that role is open updates the open draft immediately
  const saveOrch2 = await bridge.saveRole!("local", {
    patch: {
      schemaVersion: 1,
      id: "orchestrator",
      extendsBuiltin: true,
      runtime: { preferredModel: claude.id, effort: "high" },
    },
  });
  assert.equal(saveOrch2.ok, true);
  const snapAfterSave = await bridge.getSnapshot();
  assert.equal(snapAfterSave.draftSession?.provider, claude.provider);
  assert.equal(snapAfterSave.draftSession?.model, claude.id);
  assert.equal(snapAfterSave.draftSession?.effort, "high");

  // 5. Configure `planner` with codex and verify explicit roleId + setDraftRole
  await bridge.saveRole!("local", {
    patch: {
      schemaVersion: 1,
      id: "planner",
      extendsBuiltin: true,
      runtime: { preferredModel: codex.id, effort: "low" },
    },
  });
  const plannerDraft = await bridge.createSession("local", "metis", undefined, {
    roleId: "planner",
  });
  assert.equal(plannerDraft.roleId, "planner");
  assert.equal(plannerDraft.provider, codex.provider);
  assert.equal(plannerDraft.model, codex.id);
  assert.equal(plannerDraft.effort, "low");

  bridge.setDraftRole?.(plannerDraft.id, "orchestrator");
  const snapAfterRoleSwitch = await bridge.getSnapshot();
  assert.equal(snapAfterRoleSwitch.draftSession?.roleId, "orchestrator");
  assert.equal(snapAfterRoleSwitch.draftSession?.provider, claude.provider);
  assert.equal(snapAfterRoleSwitch.draftSession?.model, claude.id);

  // 6. createMaterializedSession also respects target role preset when explicit model omitted
  await bridge.saveRole!("local", {
    patch: {
      schemaVersion: 1,
      id: "explorer",
      extendsBuiltin: true,
      runtime: { preferredModel: codex.id, effort: "low" },
    },
  });
  const explorerSid = await bridge.createMaterializedSession?.("local", "metis", {
    roleId: "explorer",
  });
  assert.ok(explorerSid);
  const snapAfterExplorer = await bridge.getSnapshot();
  const explorerSession = snapAfterExplorer.sessions.find((s) => s.id === explorerSid);
  assert.equal(explorerSession?.provider, codex.provider);
  assert.equal(explorerSession?.model, codex.id);
  assert.equal(explorerSession?.effort, "low");

  // 7. Duplicate bare model IDs across providers disambiguate cleanly & custom/unprobed ACP models work with engineAffinity
  const dupCatalog = [
    { ...claude, provider: "anthropic", id: "shared-model", configured: true },
    { ...claude, provider: "acp:claude", id: "shared-model", configured: true },
    {
      ...claude,
      provider: "acp:agy",
      id: "default",
      displayName: "AGY (Default)",
      configured: true,
      reasoning: { kind: "none" as const },
    },
  ];
  assert.equal(
    formatRolePresetModelOptionValue(dupCatalog[1]!, dupCatalog),
    "acp:claude/shared-model",
  );
  assert.equal(
    resolveRolePreferredModelOptionValue("acp:claude/shared-model", dupCatalog),
    "acp:claude/shared-model",
  );
  const dupTarget = resolveRolePresetSyncTarget({
    role: {
      ...DEFAULT_MOCK_ROLES[0]!,
      runtime: { preferredModel: "acp:claude/shared-model", effort: "high" },
    },
    models: dupCatalog,
    activeProvider: "anthropic",
    activeModel: "shared-model",
    effortByModel: {},
  });
  assert.deepEqual(dupTarget, {
    provider: "acp:claude",
    model: "shared-model",
    effort: "high",
  });

  const unprobedAcpTarget = resolveRolePresetSyncTarget({
    role: {
      ...DEFAULT_MOCK_ROLES[0]!,
      runtime: {
        engineAffinity: "acp:agy",
        preferredModel: "gemini-4-neon",
        effort: "xhigh",
      },
    },
    models: dupCatalog,
    activeProvider: "anthropic",
    activeModel: "shared-model",
    effortByModel: {},
  });
  assert.deepEqual(unprobedAcpTarget, {
    provider: "acp:agy",
    model: "gemini-4-neon",
    effort: "xhigh",
  });

  // 8. Reviewer adversarial regressions:
  // (a) Single unprobed ACP engine always qualifies as `acp:<driver>/<id>` (never bare "default")
  assert.equal(
    formatRolePresetModelOptionValue(dupCatalog[2]!, [dupCatalog[2]!]),
    "acp:agy/default",
  );
  // (b) engineAffinity: "acp:agy" + bare ID that also exists on DSH MUST stay on acp:agy, never fall back to DSH
  const affinityStrictTarget = resolveRolePresetSyncTarget({
    role: {
      ...DEFAULT_MOCK_ROLES[0]!,
      runtime: {
        engineAffinity: "acp:agy",
        preferredModel: "shared-model",
        effort: "high",
      },
    },
    models: dupCatalog,
    activeProvider: "anthropic",
    activeModel: "shared-model",
    effortByModel: {},
  });
  assert.deepEqual(affinityStrictTarget, {
    provider: "acp:agy",
    model: "shared-model",
    effort: "high",
  });
  // (c) Unconfigured qualified preset under engineAffinity: "dsh" MUST NOT corrupt into { provider: "anthropic", model: "openai/..." }
  const unconfiguredQualCatalog = [
    { ...claude, provider: "anthropic", id: "claude-sonnet-4-6", configured: true },
    { ...codex, provider: "openai", id: "gpt-5.4-codex", configured: false },
  ];
  const unconfiguredQualTarget = resolveRolePresetSyncTarget({
    role: {
      ...DEFAULT_MOCK_ROLES[0]!,
      runtime: {
        engineAffinity: "dsh",
        preferredModel: "openai/gpt-5.4-codex",
      },
    },
    models: unconfiguredQualCatalog,
    activeProvider: "anthropic",
    activeModel: "claude-sonnet-4-6",
    effortByModel: {},
  });
  assert.equal(unconfiguredQualTarget, null);
  // (d) buildRolePresetSaveInput drops contradictory engineAffinity when saving a cross-engine default
  const { buildRolePresetSaveInput: buildPresetInput } = await import(
    "../renderer/components/RunProfileCapsule.tsx"
  );
  const crossEngineSaved = buildPresetInput(
    {
      ...DEFAULT_MOCK_ROLES[0]!,
      runtime: { engineAffinity: "dsh", preferredModel: "claude-sonnet-4-6" },
    },
    { preferredModel: "acp:agy/gemini-4-neon", provider: "acp:agy", effort: "xhigh" },
  );
  assert.equal(crossEngineSaved.spec.runtime?.engineAffinity, undefined);
  assert.equal(crossEngineSaved.spec.runtime?.preferredModel, "acp:agy/gemini-4-neon");

  // (e) Role editor dynamic effort reconciliation clears unsupported effort when switching models
  const { findCatalogModelForRoleDraft, reconcileRoleDraftEffortForModel } = await import(
    "../renderer/bridge/role-preset-utils.ts"
  );
  const carbonLike = {
    ...claude,
    provider: "acp:agy",
    id: "gemini-4-carbon",
    displayName: "Gemini Carbon",
    reasoning: {
      kind: "levels" as const,
      levels: [
        { id: "low", label: "Low" },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
      ],
      defaultLevel: "high",
    },
    configured: true,
  };
  const noReasonModel = {
    ...claude,
    provider: "openai",
    id: "gpt-4o",
    displayName: "GPT-4o",
    reasoning: { kind: "none" as const },
    configured: true,
  };
  const editorCatalog = [carbonLike, noReasonModel];
  const matchedCarbon = findCatalogModelForRoleDraft("acp:agy/gemini-4-carbon", editorCatalog);
  assert.equal(matchedCarbon?.id, "gemini-4-carbon");
  assert.equal(reconcileRoleDraftEffortForModel("xhigh", matchedCarbon), "");
  assert.equal(reconcileRoleDraftEffortForModel("HIGH", matchedCarbon), "high");
  assert.equal(reconcileRoleDraftEffortForModel("high", noReasonModel), "");

  // (f) Unprobed ACP catalogs: role presets must still resolve to the ACP provider instead of
  // silently falling back to the default DSH model (DeepSeek Flash regression).
  const neonLike = {
    ...carbonLike,
    id: "gemini-4-neon",
    displayName: "Gemini Neon",
    reasoning: {
      kind: "levels" as const,
      levels: [
        { id: "high", label: "High" },
        { id: "xhigh", label: "XHigh" },
      ],
      defaultLevel: "high",
    },
  };
  assert.deepEqual(
    resolveRolePresetSyncTarget({
      role: {
        ...DEFAULT_MOCK_ROLES[0]!,
        runtime: {
          engineAffinity: "acp:agy",
          preferredModel: "gemini-4-neon",
          effort: "xhigh",
        },
      },
      models: [],
      activeProvider: "deepseek-official",
      activeModel: "deepseek-flash",
      effortByModel: {},
    }),
    { provider: "acp:agy", model: "gemini-4-neon", effort: "xhigh" },
  );
  assert.deepEqual(
    resolveRolePresetSyncTarget({
      role: {
        ...DEFAULT_MOCK_ROLES[0]!,
        runtime: { preferredModel: "acp:agy/gemini-4-neon", effort: "xhigh" },
      },
      models: [],
      activeProvider: "deepseek-official",
      activeModel: "deepseek-flash",
      effortByModel: {},
    }),
    { provider: "acp:agy", model: "gemini-4-neon", effort: "xhigh" },
  );
  const otherAcpLike = { ...carbonLike, id: "other-agy-model" };
  assert.deepEqual(
    resolveRolePresetSyncTarget({
      role: {
        ...DEFAULT_MOCK_ROLES[0]!,
        runtime: { preferredModel: "gemini-4-neon", effort: "xhigh" },
      },
      models: [otherAcpLike],
      activeProvider: "deepseek-official",
      activeModel: "deepseek-flash",
      effortByModel: {},
    }),
    { provider: "acp:agy", model: "gemini-4-neon", effort: "xhigh" },
  );
  const { canonicalizeRolePreferredModelForCatalog } = await import(
    "../renderer/bridge/role-preset-utils.ts"
  );
  assert.equal(
    canonicalizeRolePreferredModelForCatalog("gemini-4-neon", [neonLike]),
    "acp:agy/gemini-4-neon",
  );
  assert.equal(
    canonicalizeRolePreferredModelForCatalog("acp:agy/gemini-4-neon", [neonLike]),
    "acp:agy/gemini-4-neon",
  );
  assert.equal(canonicalizeRolePreferredModelForCatalog("gemini-4-neon", []), "gemini-4-neon");
});

test("Round 3 M2 regression: cloning or re-typing a role drops stale legacy runtime.workRole while unchanged legacy edits preserve it", () => {
  const legacyReviewer = {
    ...DEFAULT_MOCK_ROLES.find((r) => r.id === "reviewer")!,
    runtime: {
      ...(DEFAULT_MOCK_ROLES.find((r) => r.id === "reviewer")!.runtime ?? {}),
      workRole: "audit",
    },
  };

  // 1. Cloning reviewer into a new custom role omits legacy workRole immediately
  const clonedDraft = roleToDraft(legacyReviewer, "create");
  assert.equal(clonedDraft.workRole, "");
  const clonedAsWorker = draftToRoleSpec({
    ...clonedDraft,
    id: "reviewer-cloned-worker",
    dispatchArchetype: "worker",
  });
  assert.equal(clonedAsWorker.dispatch?.archetype, "worker");
  assert.equal(clonedAsWorker.runtime?.workRole, undefined);

  // 2. Editing a legacy custom role and switching archetype from reviewer -> worker drops stale workRole
  const legacyCustom = { ...legacyReviewer, id: "custom-audit", source: "custom" as const };
  const editChangedDraft = roleToDraft(legacyCustom, "edit");
  assert.equal(editChangedDraft.workRole, "audit");
  const changedSpec = draftToRoleSpec({
    ...editChangedDraft,
    dispatchArchetype: "worker",
  });
  assert.equal(changedSpec.dispatch?.archetype, "worker");
  assert.equal(changedSpec.runtime?.workRole, undefined);

  // 3. Editing a legacy custom role WITHOUT changing archetype keeps lossless workRole round-trip
  const unchangedSpec = draftToRoleSpec(editChangedDraft);
  assert.equal(unchangedSpec.runtime?.workRole, "audit");
});
