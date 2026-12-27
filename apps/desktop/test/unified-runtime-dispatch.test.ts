import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  MetisNodeHandle,
  MetisRemoteStream,
  MetisWaterfallHandler,
  MetisWaterfallMeta,
  NodeConnectionConfig,
  NodeConnectionState,
} from "@metis/dsh-adapter";
import type {
  HostCreateSessionResponse,
  HostQuotasResponse,
  HostRespondPermissionResponse,
  HostSessionAttachmentResponse,
  HostSessionConfigResponse,
  HostSessionEventsResponse,
  HostSessionMutationResponse,
  HostSessionPromptResponse,
  HostSessionsListResponse,
} from "@metis/protocol";
import { safeRemoveTree } from "../../../scripts/safe-rm.mjs";
import {
  DesktopConfigStore,
  METIS_IPC_CHANNELS,
  createNodeRpcAdapter,
  registerNativeIpc,
  resolveAcpSessionCwd,
  resolveRuntimeSessionCwd,
  type DesktopConfig,
  type DesktopNodeItem,
  type DesktopSnapshot,
  type NativeIpcMain,
  type NodeConnectionPoolLike,
} from "../dist/main.js";

function createFakeStream<TOut = unknown, TIn = unknown>(
  initial: TOut[] = [],
  autoClose = true,
): MetisRemoteStream<TOut, TIn> {
  const queue: TOut[] = [...initial];
  let done = autoClose && queue.length === 0;
  let waiter: (() => void) | undefined;
  const wake = () => {
    waiter?.();
    waiter = undefined;
  };
  return {
    send() {},
    end() {
      done = true;
      wake();
    },
    dispose() {
      done = true;
      wake();
    },
    [Symbol.asyncIterator]() {
      return {
        async next() {
          if (queue.length > 0) {
            const value = queue.shift()!;
            if (autoClose && queue.length === 0) done = true;
            return { done: false, value };
          }
          while (queue.length === 0 && !done) {
            await new Promise<void>((r) => {
              waiter = r;
            });
          }
          return queue.length > 0
            ? { done: false, value: queue.shift()! }
            : { done: true, value: undefined };
        },
        async return() {
          done = true;
          wake();
          return { done: true, value: undefined };
        },
      };
    },
  };
}

function createFakeHandle(
  nodeId: string,
  opts: {
    invoke?: (
      service: string,
      method: string,
      args: readonly unknown[],
    ) => unknown;
    openStream?: (
      service: string,
      method: string,
      args: readonly unknown[],
    ) => MetisRemoteStream<unknown, unknown>;
    fetchJson?: (path: string, init?: RequestInit) => unknown;
  } = {},
) {
  const stateListeners = new Set<(state: NodeConnectionState) => void>();
  const waterfalls = new Map<string, MetisWaterfallHandler<unknown, unknown>>();
  let state: NodeConnectionState = "connected";
  const handle: MetisNodeHandle = {
    nodeId,
    getState: () => state,
    onStateChange: (cb) => {
      stateListeners.add(cb);
      return () => stateListeners.delete(cb);
    },
    async invoke<T = unknown>(
      service: string,
      method: string,
      args: readonly unknown[] = [],
    ): Promise<T> {
      return (await (opts.invoke
        ? opts.invoke(service, method, args)
        : { service, method, args })) as T;
    },
    openStream<TOut = unknown, TIn = unknown>(
      service: string,
      method: string,
      args: readonly unknown[] = [],
    ) {
      return (
        opts.openStream
          ? opts.openStream(service, method, args)
          : createFakeStream()
      ) as MetisRemoteStream<TOut, TIn>;
    },
    onEvent() {
      return () => {};
    },
    onWaterfall(name, handler) {
      waterfalls.set(name, handler as MetisWaterfallHandler<unknown, unknown>);
      return () => {
        waterfalls.delete(name);
      };
    },
    async fetchJson<T = unknown>(path: string, init?: RequestInit): Promise<T> {
      return (opts.fetchJson ? await opts.fetchJson(path, init) : {}) as T;
    },
    async fetchText() {
      return "";
    },
    async dispose() {
      state = "disconnected";
      stateListeners.clear();
      waterfalls.clear();
    },
  };
  return {
    handle,
    triggerWaterfall(
      name: string,
      payload: unknown,
      meta: MetisWaterfallMeta = {},
    ) {
      const fn = waterfalls.get(name);
      assert.ok(fn, `missing waterfall handler for ${name}`);
      return fn(payload, meta);
    },
  };
}

function createFakePool(
  factory: (cfg: NodeConnectionConfig) => ReturnType<typeof createFakeHandle>,
) {
  const handles = new Map<string, ReturnType<typeof createFakeHandle>>();
  const pool: NodeConnectionPoolLike = {
    async connectNode(config) {
      const created = factory(config);
      handles.set(config.nodeId, created);
      return created.handle;
    },
    getNode: (nodeId) => handles.get(nodeId)?.handle,
    async disconnectNode(nodeId) {
      const existing = handles.get(nodeId);
      handles.delete(nodeId);
      await existing?.handle.dispose();
    },
    async dispose() {
      for (const h of handles.values()) await h.handle.dispose();
      handles.clear();
    },
  };
  return { pool, handles };
}

const SAMPLE_CONFIG: DesktopConfig = {
  version: 1,
  deviceId: "aa:bb:cc:dd:ee:ff",
  deviceLabel: "Test Mac",
  publicKeyPem: "PUBLIC",
  privateKeyPem: "PRIVATE",
  directNodes: [],
  enableLocalPrivate: true,
};

const SAMPLE_NODES: DesktopNodeItem[] = [
  {
    id: "local-private",
    name: "This Mac",
    kind: "local-private",
    platform: "darwin",
    status: "online",
    tags: [],
    baseUrl: "http://127.0.0.1:4790",
    authenticatedUrl: "http://127.0.0.1:4790/?token=local-secret",
  },
];

const ROUTE_404_ERR = (path: string) =>
  new Error(
    `dsh-adapter: fetchJson(${path}) failed with HTTP 404: {"ok":false,"code":"NOT_FOUND","error":"Not found"}`,
  );

const DOMAIN_404_ERR = (path: string, code: string) =>
  new Error(
    `dsh-adapter: fetchJson(${path}) failed with HTTP 404: {"ok":false,"code":"${code}","error":"${code.toLowerCase()}"}`,
  );

test("1. sessions:attachment unifies DSH & ACP via GET /api/metis/sessions/attachment with 404 fallback and domain-404 guard", async () => {
  const fetches: string[] = [];
  const invokes: Array<{ service: string; method: string; args: readonly unknown[] }> = [];
  let mode: "unified" | "route-404" | "domain-404" = "unified";

  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      invoke: (service, method, args) => {
        invokes.push({ service, method, args });
        return {
          attachment: (args[0] as { attachment: unknown }).attachment,
          data: "RFNILUZBTExCQUNL",
        };
      },
      fetchJson: (path) => {
        fetches.push(path);
        if (path.startsWith("/api/metis/sessions/attachment?")) {
          if (mode === "route-404") throw ROUTE_404_ERR(path);
          if (mode === "domain-404") {
            throw DOMAIN_404_ERR(path, "ATTACHMENT_NOT_FOUND");
          }
          const url = new URL(`http://local${path}`);
          return {
            ok: true,
            attachment: {
              type: "image",
              attachmentId: url.searchParams.get("attachmentId"),
              mediaType: url.searchParams.get("mediaType") ?? "image/png",
              bytes: Number(url.searchParams.get("bytes") ?? 42),
              width: Number(url.searchParams.get("width") ?? 100),
              height: Number(url.searchParams.get("height") ?? 80),
              name: url.searchParams.get("name") ?? undefined,
            },
            data: "VU5JRklFRA==",
          };
        }
        if (path.startsWith("/api/metis/acp/sessions/attachment?")) {
          return {
            ok: true,
            attachment: {
              attachmentId: "11111111-2222-3333-4444-555555555555",
              mediaType: "image/png",
              bytes: 99,
              name: "legacy-acp.png",
            },
            data: "QUNQLUxFR0FDWQ==",
          };
        }
        throw ROUTE_404_ERR(path);
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
  });

  try {
    // Unified DSH (nested attachment + originalDimensions)
    const dshUnified = await adapter.call<HostSessionAttachmentResponse>(
      "local-private",
      "sessions:attachment",
      {
        nodeId: "local-private",
        sessionId: "dsh-1",
        attachment: {
          attachmentId: "att-dsh-1",
          mediaType: "IMAGE/PNG",
          bytes: 1024,
          width: 640,
          height: 480,
          name: "shot.png",
          originalDimensions: { width: 1280, height: 960 },
        },
      },
    );
    assert.equal(dshUnified.ok, true);
    if (dshUnified.ok) {
      assert.equal(dshUnified.data.ok, true);
      assert.equal(dshUnified.data.data, "VU5JRklFRA==");
      assert.equal(dshUnified.data.attachment.attachmentId, "att-dsh-1");
    }
    assert.equal(invokes.length, 0);
    assert.equal(
      fetches[0],
      "/api/metis/sessions/attachment?sessionId=dsh-1&attachmentId=att-dsh-1&mediaType=image%2Fpng&bytes=1024&width=640&height=480&name=shot.png&originalWidth=1280&originalHeight=960",
    );

    // Unified ACP (flat attachmentId, no dimensions required)
    const acpUnified = await adapter.call<HostSessionAttachmentResponse>(
      "local-private",
      "sessions:attachment",
      {
        nodeId: "local-private",
        sessionId: "acp-agy-1",
        attachmentId: "11111111-2222-3333-4444-555555555555",
      },
    );
    assert.equal(acpUnified.ok, true);
    if (acpUnified.ok) {
      assert.equal(acpUnified.data.data, "VU5JRklFRA==");
    }
    assert.equal(
      fetches[1],
      "/api/metis/sessions/attachment?sessionId=acp-agy-1&attachmentId=11111111-2222-3333-4444-555555555555",
    );

    // Domain 404 MUST NOT fall back to legacy DSH or ACP
    mode = "domain-404";
    const domainRes = await adapter.call("local-private", "sessions:attachment", {
      nodeId: "local-private",
      sessionId: "acp-agy-1",
      attachmentId: "11111111-2222-3333-4444-555555555555",
    });
    assert.equal(domainRes.ok, false);
    assert.equal(domainRes.code, "ATTACHMENT_NOT_FOUND");
    assert.equal(invokes.length, 0);
    assert.equal(
      fetches.some((p) => p.startsWith("/api/metis/acp/sessions/attachment")),
      false,
    );

    // Route 404 falls back to DSH RPC and legacy ACP HTTP
    mode = "route-404";
    const dshFallback = await adapter.call("local-private", "sessions:attachment", {
      nodeId: "local-private",
      sessionId: "dsh-1",
      attachmentId: "att-dsh-1",
      mediaType: "image/png",
      bytes: 1024,
      width: 640,
      height: 480,
      originalWidth: 1280,
      originalHeight: 960,
    });
    assert.equal(dshFallback.ok, true);
    assert.deepEqual(invokes[0], {
      service: "session",
      method: "attachment",
      args: [
        {
          sessionId: "dsh-1",
          attachment: {
            attachmentId: "att-dsh-1",
            mediaType: "image/png",
            bytes: 1024,
            width: 640,
            height: 480,
            originalDimensions: { width: 1280, height: 960 },
          },
        },
      ],
    });

    const acpFallback = await adapter.call("local-private", "sessions:attachment", {
      nodeId: "local-private",
      sessionId: "acp-agy-1",
      attachmentId: "11111111-2222-3333-4444-555555555555",
    });
    assert.equal(acpFallback.ok, true);
    if (acpFallback.ok) {
      assert.equal((acpFallback.data as { data: string }).data, "QUNQLUxFR0FDWQ==");
    }
    assert.ok(
      fetches.includes(
        "/api/metis/acp/sessions/attachment?sessionId=acp-agy-1&attachmentId=11111111-2222-3333-4444-555555555555",
      ),
    );

    // Validation guards reject traversal and non-raster media types
    const traversal = await adapter.call("local-private", "sessions:attachment", {
      nodeId: "local-private",
      sessionId: "dsh-1",
      attachmentId: "../secret.png",
    });
    assert.equal(traversal.ok, false);
    assert.equal(traversal.code, "INVALID_REQUEST");

    const svg = await adapter.call("local-private", "sessions:attachment", {
      nodeId: "local-private",
      sessionId: "dsh-1",
      attachmentId: "att-svg",
      mediaType: "image/svg+xml",
    });
    assert.equal(svg.ok, false);
    assert.equal(svg.code, "INVALID_REQUEST");
  } finally {
    await adapter.dispose();
  }
});

test("2. attention:respondApproval checks live DSH waterfall first, then POST /api/metis/sessions/permission, with 404 fallback", async () => {
  const unifiedBodies: Array<Record<string, unknown>> = [];
  const legacyBodies: Array<Record<string, unknown>> = [];
  let mode: "unified" | "route-404" | "all-404" | "domain-404" = "unified";

  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path, init) => {
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        if (path === "/api/metis/sessions/permission") {
          unifiedBodies.push(body);
          if (mode === "route-404" || mode === "all-404") {
            throw ROUTE_404_ERR(path);
          }
          if (mode === "domain-404") {
            throw DOMAIN_404_ERR(path, "SESSION_NOT_FOUND");
          }
          return {
            ok: true,
            sessionId: body.sessionId,
            requestId: body.requestId,
            decision: body.decision,
            session: {
              sessionId: body.sessionId,
              engineId: "acp:agy",
              protocol: "acp",
              cwd: "/repo",
              state: "running",
              archived: false,
              pendingPermissions: [],
            },
          };
        }
        if (path === "/api/metis/acp/sessions/permission") {
          legacyBodies.push(body);
          if (mode === "all-404") throw ROUTE_404_ERR(path);
          return { ok: true, legacy: true };
        }
        throw ROUTE_404_ERR(path);
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
  });

  try {
    // Establish node handle & waterfall listener
    await adapter.call("local-private", "sessions:list", { nodeId: "local-private" });
    const fake = fakePool.handles.get("local-private")!;

    // 1. Live DSH WS waterfall takes precedence over HTTP
    const wfPromise = fake.triggerWaterfall(
      "approval/request",
      { toolName: "bash", callId: "wf-1", reason: "run" },
      { agentId: "dsh-1" },
    );
    const wfRes = await adapter.call("local-private", "attention:respondApproval", {
      nodeId: "local-private",
      sessionId: "dsh-1",
      requestId: "wf-1",
      decision: "allow_once",
      rememberSession: true,
    });
    assert.deepEqual(wfRes, { ok: true, data: { resolved: true } });
    assert.equal(await wfPromise, "allowed-once");
    assert.equal(unifiedBodies.length, 0);

    // Subsequent identical tool request auto-approved by session grant
    const wfSecond = fake.triggerWaterfall(
      "approval/request",
      { toolName: "bash", callId: "wf-2", reason: "run again" },
      { agentId: "dsh-1" },
    );
    assert.equal(await wfSecond, "allowed-once");

    // 2. Non-waterfall request routes to unified POST /api/metis/sessions/permission
    const unifiedRes = await adapter.call<HostRespondPermissionResponse>(
      "local-private",
      "attention:respondApproval",
      {
        nodeId: "local-private",
        sessionId: "acp-agy-1",
        requestId: "perm-1",
        decision: "approve",
        optionId: "allow_once",
        rememberSession: true,
      },
    );
    assert.equal(unifiedRes.ok, true);
    if (unifiedRes.ok) {
      assert.equal(unifiedRes.data.decision, "allow_session");
      assert.equal(unifiedRes.data.session?.sessionId, "acp-agy-1");
      assert.deepEqual(unifiedRes.data.session?.pendingPermissions, []);
    }
    assert.deepEqual(unifiedBodies[0], {
      sessionId: "acp-agy-1",
      requestId: "perm-1",
      decision: "allow_session",
      optionId: "allow_once",
      rememberSession: true,
    });

    // 3. Domain 404 does NOT fall back to legacy ACP route
    mode = "domain-404";
    const missingRes = await adapter.call("local-private", "attention:respondApproval", {
      nodeId: "local-private",
      sessionId: "acp-missing",
      requestId: "perm-missing",
      decision: "deny",
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.code, "SESSION_NOT_FOUND");
    assert.equal(legacyBodies.length, 0);

    // 4. Route 404 falls back cleanly to /api/metis/acp/sessions/permission
    mode = "route-404";
    assert.equal(
      (
        await adapter.call("local-private", "attention:respondApproval", {
          nodeId: "local-private",
          sessionId: "acp-agy-1",
          requestId: "perm-2",
          decision: "allow_session",
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await adapter.call("local-private", "attention:respondApproval", {
          nodeId: "local-private",
          sessionId: "acp-agy-1",
          requestId: "perm-3",
          decision: "cancel",
          optionId: "should-not-forward",
          rememberSession: true,
        })
      ).ok,
      true,
    );
    assert.equal(
      (
        await adapter.call("local-private", "attention:respondApproval", {
          nodeId: "local-private",
          sessionId: "acp-agy-1",
          requestId: "perm-4",
          decision: "reject",
          optionId: "reject_once",
        })
      ).ok,
      true,
    );
    assert.deepEqual(legacyBodies, [
      {
        sessionId: "acp-agy-1",
        requestId: "perm-2",
        optionId: "allow_once",
        rememberSession: true,
      },
      {
        sessionId: "acp-agy-1",
        requestId: "perm-3",
        cancel: true,
      },
      {
        sessionId: "acp-agy-1",
        requestId: "perm-4",
        optionId: "reject_once",
      },
    ]);

    // 5. Stale DSH approval on pure-DSH legacy node returns { resolved: false }
    mode = "all-404";
    const staleDsh = await adapter.call("local-private", "attention:respondApproval", {
      nodeId: "local-private",
      sessionId: "dsh-stale",
      approvalId: "ap-expired",
      decision: "approve",
    });
    assert.deepEqual(staleDsh, { ok: true, data: { resolved: false } });
  } finally {
    await adapter.dispose();
  }
});

test("2b. attention:respondApproval returns { resolved: false } for stale DSH approval when unified server returns 501 UNSUPPORTED_OPERATION, while surfacing ACP errors", async () => {
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path) => {
        if (path === "/api/metis/sessions/permission") {
          throw new Error(
            'POST /api/metis/sessions/permission failed: HTTP 501 {"ok":false,"code":"UNSUPPORTED_OPERATION","error":"WS waterfall only"}',
          );
        }
        throw ROUTE_404_ERR(path);
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
  });

  try {
    const staleDshNewServer = await adapter.call("local-private", "attention:respondApproval", {
      nodeId: "local-private",
      sessionId: "dsh-1",
      approvalId: "expired-wf-id",
      decision: "allow_once",
    });
    assert.deepEqual(staleDshNewServer, { ok: true, data: { resolved: false } });

    const acp501 = await adapter.call("local-private", "attention:respondApproval", {
      nodeId: "local-private",
      sessionId: "acp-agy-1",
      requestId: "perm-1",
      decision: "allow_once",
    });
    assert.equal(acp501.ok, false);
    assert.equal(acp501.code, "UNSUPPORTED_OPERATION");
  } finally {
    await adapter.dispose();
  }
});

test("3. sessions:create unifies DSH & ACP via POST /api/metis/sessions with 404 fallback", async () => {
  const unifiedBodies: Array<Record<string, unknown>> = [];
  const legacyAcpCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
  const dshInvokes: Array<{ service: string; method: string; args: readonly unknown[] }> = [];
  let mode: "unified" | "route-404" | "bad-request" = "unified";

  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      invoke: (service, method, args) => {
        dshInvokes.push({ service, method, args });
        if (service === "session" && method === "create") {
          return { sessionId: "dsh-legacy-1" };
        }
        if (service === "commands" && method === "execute") {
          return { result: { kind: "success", text: "ok" } };
        }
        return { ok: true };
      },
      fetchJson: (path, init) => {
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        if (path === "/api/metis/sessions" && init?.method === "POST") {
          unifiedBodies.push(body);
          if (mode === "route-404") throw ROUTE_404_ERR(path);
          if (mode === "bad-request") {
            throw new Error(
              'POST /api/metis/sessions failed: HTTP 400 {"ok":false,"code":"BAD_REQUEST","error":"missing cwd"}',
            );
          }
          const isAcp =
            typeof body.provider === "string" && body.provider.startsWith("acp:");
          const sid = isAcp ? "acp-agy-new" : "dsh-new-1";
          return {
            ok: true,
            sessionId: sid,
            session: {
              sessionId: sid,
              engineId: isAcp ? body.provider : "dsh",
              protocol: isAcp ? "acp" : "dsh",
              cwd: typeof body.cwd === "string" ? body.cwd : "/repo/ws",
              workspaceId: typeof body.workspaceId === "string" ? body.workspaceId : undefined,
              title: typeof body.title === "string" ? body.title : undefined,
              state: "idle",
              archived: false,
              permissionMode: body.permissionMode,
              model: body.model,
              effort: body.reasoningEffort,
            },
          };
        }
        if (path.startsWith("/api/metis/acp/sessions")) {
          legacyAcpCalls.push({ path, body });
          if (path === "/api/metis/acp/sessions") {
            return {
              session: {
                sessionId: "acp-agy-legacy-1",
                driverId: "agy",
                cwd: body.cwd,
                title: body.title,
                state: "idle",
                archived: false,
              },
            };
          }
          return { ok: true };
        }
        throw ROUTE_404_ERR(path);
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
  });

  try {
    // 1. Unified DSH create
    const dshRes = await adapter.call<HostCreateSessionResponse>(
      "local-private",
      "sessions:create",
      {
        nodeId: "local-private",
        workspaceId: "ws-1",
        cwd: "/ignored-when-ws",
        provider: "deepseek",
        model: "deepseek-reasoner",
        reasoningEffort: "high",
        permissionMode: "plan",
        agentPreset: "coder",
      },
    );
    assert.equal(dshRes.ok, true);
    if (dshRes.ok) {
      assert.equal(dshRes.data.sessionId, "dsh-new-1");
      assert.equal(dshRes.data.session?.workspaceId, "ws-1");
      assert.equal(dshRes.data.session?.permissionMode, "plan");
    }
    assert.deepEqual(unifiedBodies[0], {
      provider: "deepseek",
      workspaceId: "ws-1",
      agentPreset: "coder",
      permissionMode: "plan",
      model: "deepseek-reasoner",
      reasoningEffort: "high",
    });

    // 2. Unified ACP create via engineId normalization ("agy" -> "acp:agy")
    const acpRes = await adapter.call<HostCreateSessionResponse>(
      "local-private",
      "sessions:create",
      {
        nodeId: "local-private",
        engineId: "agy",
        cwd: "/repo/acp",
        title: "ACP Task",
        permissionMode: "auto-edit",
        model: "gemini-3-pro",
        reasoningEffort: "medium",
        additionalDirectories: ["/repo/shared"],
        mcpServers: [{ name: "docs", command: "mcp-docs" }],
        isWorktree: true,
        mainRepoRoot: "/repo",
        branch: "feat/unified",
      },
    );
    assert.equal(acpRes.ok, true);
    if (acpRes.ok) {
      assert.equal(acpRes.data.sessionId, "acp-agy-new");
      assert.equal(acpRes.data.session?.protocol, "acp");
    }
    assert.deepEqual(unifiedBodies[1], {
      provider: "acp:agy",
      cwd: "/repo/acp",
      title: "ACP Task",
      permissionMode: "auto-edit",
      model: "gemini-3-pro",
      reasoningEffort: "medium",
      additionalDirectories: ["/repo/shared"],
      mcpServers: [{ name: "docs", command: "mcp-docs" }],
      isWorktree: true,
      mainRepoRoot: "/repo",
      branch: "feat/unified",
    });

    // 3. Invalid permissionMode rejected before HTTP
    const badPerm = await adapter.call("local-private", "sessions:create", {
      nodeId: "local-private",
      permissionMode: "bogus",
    });
    assert.equal(badPerm.ok, false);
    assert.equal(badPerm.code, "INVALID_REQUEST");

    // 4. Domain error does NOT fall back
    mode = "bad-request";
    const errRes = await adapter.call("local-private", "sessions:create", {
      nodeId: "local-private",
      engineId: "agy",
    });
    assert.equal(errRes.ok, false);
    assert.equal(errRes.code, "BAD_REQUEST");
    assert.equal(legacyAcpCalls.length, 0);

    // 5. Route 404 fallback for DSH (skips selectModel when provider === "dsh", calls selectModel for LLM provider)
    mode = "route-404";
    const dshFallbackNoLlm = await adapter.call("local-private", "sessions:create", {
      nodeId: "local-private",
      workspaceId: "ws-legacy",
      engineId: "dsh",
      model: "deepseek-chat",
      permissionMode: "plan",
    });
    assert.equal(dshFallbackNoLlm.ok, true);
    assert.deepEqual(
      dshInvokes.map((c) => [c.service, c.method, c.args]),
      [
        ["session", "create", [{ workspaceId: "ws-legacy" }]],
        ["commands", "execute", ["dsh-legacy-1", "/permission plan", []]],
      ],
    );

    dshInvokes.length = 0;
    const dshFallbackWithLlm = await adapter.call("local-private", "sessions:create", {
      nodeId: "local-private",
      cwd: "/repo/legacy",
      provider: "deepseek",
      model: "deepseek-reasoner",
      reasoningEffort: "high",
    });
    assert.equal(dshFallbackWithLlm.ok, true);
    assert.deepEqual(
      dshInvokes.map((c) => [c.service, c.method, c.args]),
      [
        ["session", "create", [{ cwd: "/repo/legacy" }]],
        [
          "session",
          "selectModel",
          [
            {
              sessionId: "dsh-legacy-1",
              provider: "deepseek",
              model: "deepseek-reasoner",
              reasoningEffort: "high",
            },
          ],
        ],
      ],
    );

    // 6. Route 404 fallback for ACP
    const acpFallback = await adapter.call<HostCreateSessionResponse>(
      "local-private",
      "sessions:create",
      {
        nodeId: "local-private",
        provider: "acp:agy",
        cwd: "/repo/acp-legacy",
        title: "Legacy ACP",
        permissionMode: "full-access",
        model: "gemini-3-pro",
        reasoningEffort: "high",
      },
    );
    assert.equal(acpFallback.ok, true);
    if (acpFallback.ok) {
      assert.equal(acpFallback.data.sessionId, "acp-agy-legacy-1");
      assert.equal(acpFallback.data.session?.engineId, "acp:agy");
      assert.equal(acpFallback.data.session?.permissionMode, "full-access");
      assert.equal(acpFallback.data.session?.model, "gemini-3-pro");
      assert.equal(acpFallback.data.session?.effort, "high");
    }
    assert.deepEqual(legacyAcpCalls, [
      {
        path: "/api/metis/acp/sessions",
        body: {
          driverId: "agy",
          cwd: "/repo/acp-legacy",
          title: "Legacy ACP",
        },
      },
      {
        path: "/api/metis/acp/sessions/permission-mode",
        body: { sessionId: "acp-agy-legacy-1", mode: "full-access" },
      },
      {
        path: "/api/metis/acp/sessions/config",
        body: {
          sessionId: "acp-agy-legacy-1",
          configId: "model",
          value: "gemini-3-pro",
        },
      },
      {
        path: "/api/metis/acp/sessions/config",
        body: {
          sessionId: "acp-agy-legacy-1",
          configId: "thought_level",
          value: "high",
        },
      },
    ]);
  } finally {
    await adapter.dispose();
  }
});

test("4. chat:send/queue/steer unifies DSH & ACP via POST /api/metis/sessions/prompt with 404 fallback and subagent guards", async () => {
  const unifiedBodies: Array<Record<string, unknown>> = [];
  const legacyAcpBodies: Array<Record<string, unknown>> = [];
  const dshInvokes: Array<{ service: string; method: string; args: readonly unknown[] }> = [];
  let mode: "unified" | "route-404" | "domain-404" = "unified";

  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      invoke: (service, method, args) => {
        dshInvokes.push({ service, method, args });
        return { accepted: true };
      },
      fetchJson: (path, init) => {
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        if (path === "/api/metis/sessions/prompt") {
          unifiedBodies.push(body);
          if (mode === "route-404") throw ROUTE_404_ERR(path);
          if (mode === "domain-404") throw DOMAIN_404_ERR(path, "SESSION_NOT_FOUND");
          return {
            ok: true,
            accepted: true,
            sessionId: body.sessionId,
            turnId: "turn-1",
          };
        }
        if (path === "/api/metis/acp/sessions/prompt") {
          legacyAcpBodies.push(body);
          return { ok: true, accepted: true };
        }
        throw ROUTE_404_ERR(path);
      },
    }),
  );

  let seq = 0;
  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
    nextId: () => `gen-${++seq}`,
  });

  try {
    // 1. Unified DSH send, queue, steer, and continuable subagent
    const sendRes = await adapter.call<HostSessionPromptResponse>(
      "local-private",
      "chat:send",
      {
        nodeId: "local-private",
        sessionId: "dsh-1",
        text: "hello unified",
        attachments: [
          { type: "image", mediaType: "IMAGE/PNG", data: "QUJD", name: "a.png" },
          { type: "image", mediaType: "image/svg+xml", data: "PHN2Zz4=" },
          { type: "file", receiptId: "rcpt-1" },
        ],
        clientTimeZone: "Asia/Shanghai",
      },
    );
    assert.equal(sendRes.ok, true);
    if (sendRes.ok) {
      assert.equal(sendRes.data.accepted, true);
      assert.equal(sendRes.data.turnId, "turn-1");
    }
    assert.deepEqual(unifiedBodies[0], {
      sessionId: "dsh-1",
      text: "hello unified",
      attachments: [
        { type: "image", mediaType: "image/png", data: "QUJD", name: "a.png" },
        { type: "file", receiptId: "rcpt-1" },
      ],
      mode: "send",
      requestId: "gen-1",
      clientTimeZone: "Asia/Shanghai",
    });

    await adapter.call("local-private", "chat:queue", {
      nodeId: "local-private",
      sessionId: "dsh-1",
      text: "queued item",
    });
    assert.equal(unifiedBodies[1]?.mode, "queue");

    await adapter.call("local-private", "chat:steer", {
      nodeId: "local-private",
      sessionId: "dsh-sub-1",
      text: "steer child",
      isSubagent: true,
      subagentMode: "continuable",
    });
    assert.deepEqual(unifiedBodies[2], {
      sessionId: "dsh-sub-1",
      text: "steer child",
      mode: "steer",
      requestId: "gen-3",
      isSubagent: true,
      subagentMode: "continuable",
    });

    // One-shot subagent rejected locally without HTTP/RPC
    const oneShot = await adapter.call("local-private", "chat:send", {
      nodeId: "local-private",
      sessionId: "dsh-sub-oneshot",
      text: "blocked",
      isSubagent: true,
      subagentMode: "one-shot",
    });
    assert.equal(oneShot.ok, false);
    assert.equal(oneShot.code, "SUBAGENT_NOT_RESUMABLE");
    assert.equal(unifiedBodies.length, 3);

    // 2. Unified ACP send with resourceLinks & idempotencyKey
    await adapter.call("local-private", "chat:send", {
      nodeId: "local-private",
      sessionId: "acp-agy-1",
      text: "inspect file",
      idempotencyKey: "idem-99",
      resourceLinks: [{ uri: "file:///repo/README.md", name: "README.md", mimeType: "text/markdown" }],
    });
    assert.deepEqual(unifiedBodies[3], {
      sessionId: "acp-agy-1",
      text: "inspect file",
      resourceLinks: [{ uri: "file:///repo/README.md", name: "README.md", mediaType: "text/markdown" }],
      mode: "send",
      requestId: "idem-99",
    });

    // 3. Domain 404 MUST NOT fall back
    mode = "domain-404";
    const missing = await adapter.call("local-private", "chat:send", {
      nodeId: "local-private",
      sessionId: "acp-missing",
      text: "hi",
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "SESSION_NOT_FOUND");
    assert.equal(legacyAcpBodies.length, 0);
    assert.equal(dshInvokes.length, 0);

    // 4. Route 404 fallback: ACP builds legacy blocks; DSH invokes session.prompt / subagents.prompt
    mode = "route-404";
    const acpFallback = await adapter.call("local-private", "chat:send", {
      nodeId: "local-private",
      sessionId: "acp-agy-1",
      text: "check this",
      requestId: "req-acp-fallback",
      attachments: [
        { type: "image", mediaType: "image/png", data: "QUJD", name: "img.png" },
        {
          type: "file",
          name: "notes.txt",
          mediaType: "text/plain",
          data: Buffer.from("hello file", "utf8").toString("base64"),
        },
      ],
      resourceLinks: [{ uri: "file:///repo/a.ts", name: "a.ts", mediaType: "text/typescript" }],
    });
    assert.equal(acpFallback.ok, true);
    assert.deepEqual(legacyAcpBodies[0], {
      sessionId: "acp-agy-1",
      text: "check this",
      blocks: [
        { type: "text", text: "check this" },
        { type: "image", mimeType: "image/png", data: "QUJD", name: "img.png" },
        {
          type: "resource",
          resource: {
            uri: "file:///uploaded/notes.txt",
            mimeType: "text/plain",
            text: "hello file",
          },
        },
        {
          type: "resource_link",
          uri: "file:///repo/a.ts",
          name: "a.ts",
          mimeType: "text/typescript",
        },
      ],
      idempotencyKey: "req-acp-fallback",
      async: true,
    });

    await adapter.call("local-private", "chat:send", {
      nodeId: "local-private",
      sessionId: "dsh-1",
      text: "legacy root",
      requestId: "req-dsh-root",
    });
    await adapter.call("local-private", "chat:steer", {
      nodeId: "local-private",
      sessionId: "dsh-child-1",
      text: "legacy child",
      requestId: "req-dsh-child",
      isSubagent: true,
    });
    assert.deepEqual(dshInvokes, [
      {
        service: "session",
        method: "prompt",
        args: [
          {
            requestId: "req-dsh-root",
            sessionId: "dsh-1",
            mode: "queue",
            content: [{ type: "text", text: "legacy root" }],
          },
        ],
      },
      {
        service: "subagents",
        method: "prompt",
        args: [
          {
            requestId: "req-dsh-child",
            childSessionId: "dsh-child-1",
            delivery: "steer",
            content: [{ type: "text", text: "legacy child" }],
          },
        ],
      },
    ]);
  } finally {
    await adapter.dispose();
  }
});

test("5. runtime:sessions queries GET /api/metis/sessions and falls back on 404 merging DSH + workspace + ACP", async () => {
  let mode: "unified" | "route-404" | "route-404-no-acp" = "unified";

  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      invoke: (service, method) => {
        if (service === "session" && method === "list") {
          return {
            items: [
              {
                sessionId: "dsh-1",
                cwd: "/repo/a",
                title: "DSH Task",
                updatedAt: 2000,
                running: true,
                projections: {
                  asOfSeq: 42,
                  values: {
                    modelSelection: {
                      next: {
                        provider: "deepseek",
                        model: "deepseek-reasoner",
                        reasoningEffort: "high",
                      },
                    },
                    permissions: { currentValue: "plan" },
                  },
                },
              },
              {
                sessionId: "dsh-archived",
                cwd: "/repo/b",
                updatedAt: 500,
              },
            ],
          };
        }
        return {};
      },
      openStream: (service, method) => {
        if (service === "workspace" && method === "follow") {
          return createFakeStream([
            {
              type: "baseline",
              value: {
                items: [
                  { workspaceId: "ws-a", path: "/repo/a", sessionIds: ["dsh-1"] },
                  { workspaceId: "ws-b", path: "/repo/b", sessionIds: [] },
                ],
                archivedSessionIds: ["dsh-archived"],
                pinnedSessionIds: ["dsh-1"],
              },
            },
          ]);
        }
        return createFakeStream();
      },
      fetchJson: (path) => {
        if (path === "/api/metis/sessions") {
          if (mode !== "unified") throw ROUTE_404_ERR(path);
          return {
            sessions: [
              {
                sessionId: "acp-agy-1",
                engineId: "acp:agy",
                protocol: "acp",
                cwd: "/repo/acp",
                state: "approval",
                archived: false,
                lastActivityMs: 3000,
                pendingPermissions: [{ requestId: "p1", toolName: "bash" }],
              },
              {
                sessionId: "dsh-1",
                engineId: "dsh",
                protocol: "dsh",
                cwd: "/repo/a",
                workspaceId: "ws-a",
                state: "idle",
                archived: false,
                pinned: true,
                lastActivityMs: 2000,
              },
            ],
          };
        }
        if (path === "/api/metis/acp/sessions") {
          if (mode === "route-404-no-acp") throw ROUTE_404_ERR(path);
          return {
            sessions: [
              {
                sessionId: "acp-agy-1",
                driverId: "agy",
                driverName: "Antigravity",
                cwd: "/repo/acp",
                state: "running",
                archived: false,
                lastActivityMs: 3000,
                model: "gemini-3-pro",
                thoughtLevel: "high",
                permissionMode: "auto-edit",
                lastSeq: 9,
              },
            ],
          };
        }
        throw ROUTE_404_ERR(path);
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
  });

  try {
    // 1. Unified GET /api/metis/sessions
    const unified = await adapter.call<HostSessionsListResponse>(
      "local-private",
      "runtime:sessions",
      { nodeId: "local-private" },
    );
    assert.equal(unified.ok, true);
    if (unified.ok) {
      assert.equal(unified.data.sessions.length, 2);
      assert.equal(unified.data.sessions[0]?.sessionId, "acp-agy-1");
      assert.equal(unified.data.sessions[0]?.pendingPermissions?.length, 1);
      assert.equal(unified.data.sessions[1]?.workspaceId, "ws-a");
    }

    // 2. Legacy 404 fallback merges DSH + workspace/follow + ACP sorted by lastActivityMs desc
    mode = "route-404";
    const fallback = await adapter.call<HostSessionsListResponse>(
      "local-private",
      "runtime:sessions",
      { nodeId: "local-private" },
    );
    assert.equal(fallback.ok, true);
    if (fallback.ok) {
      assert.deepEqual(
        fallback.data.sessions.map((s) => s.sessionId),
        ["acp-agy-1", "dsh-1", "dsh-archived"],
      );
      const acp = fallback.data.sessions[0]!;
      assert.equal(acp.engineId, "acp:agy");
      assert.equal(acp.protocol, "acp");
      assert.equal(acp.effort, "high");
      assert.equal(acp.lastSeq, 9);

      const dsh = fallback.data.sessions[1]!;
      assert.equal(dsh.protocol, "dsh");
      assert.equal(dsh.workspaceId, "ws-a");
      assert.equal(dsh.pinned, true);
      assert.equal(dsh.state, "running");
      assert.equal(dsh.permissionMode, "plan");
      assert.equal(dsh.lastSeq, 42);
      assert.equal(dsh.asOfSeq, 42);

      const archived = fallback.data.sessions[2]!;
      assert.equal(archived.archived, true);
      assert.equal(archived.state, "archived");
      assert.equal(archived.workspaceId, "ws-b");
    }

    // 3. Survives legacy node where /api/metis/acp/sessions also returns 404
    mode = "route-404-no-acp";
    const dshOnly = await adapter.call<HostSessionsListResponse>(
      "local-private",
      "runtime:sessions",
      { nodeId: "local-private" },
    );
    assert.equal(dshOnly.ok, true);
    if (dshOnly.ok) {
      assert.deepEqual(
        dshOnly.data.sessions.map((s) => s.sessionId),
        ["dsh-1", "dsh-archived"],
      );
    }
  } finally {
    await adapter.dispose();
  }
});

test("6. runtime:sessionEvents passes through all 11 enriched fields on unified path and 404 ACP fallback", async () => {
  let mode: "unified" | "route-404" | "route-404-empty-perms" | "domain-404" =
    "unified";

  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path) => {
        if (path.startsWith("/api/metis/sessions/events?")) {
          if (mode === "route-404" || mode === "route-404-empty-perms") {
            throw ROUTE_404_ERR(path);
          }
          if (mode === "domain-404") throw DOMAIN_404_ERR(path, "SESSION_NOT_FOUND");
          return {
            sessionId: "acp-agy-sub-1",
            protocol: "acp",
            events: [
              {
                seq: 5,
                sessionId: "acp-agy-sub-1",
                protocol: "acp",
                timestampMs: 1_700_000_000_000,
                kind: "assistant_delta",
                text: "working",
              },
            ],
            lastSeq: 5,
            hasMore: false,
            state: "approval",
            pendingPermissions: [
              {
                requestId: "req-1",
                toolName: "bash",
                callId: "tc-1",
                command: "rm -rf tmp",
                options: [{ optionId: "allow_once", label: "Allow once" }],
              },
            ],
            configOptions: [
              {
                id: "model",
                name: "Model",
                currentValue: "gemini-3-pro",
                options: [{ value: "gemini-3-pro", name: "Gemini 3 Pro" }],
              },
            ],
            usage: {
              contextUsedTokens: 12000,
              contextWindowTokens: 128000,
              inputTokens: 8000,
              outputTokens: 4000,
              systemTokens: 1500,
              toolsTokens: 500,
              messageTokens: 6000,
            },
            lastTelemetry: {
              turnId: "t-5",
              tokPerSec: 65,
              ttftMs: 240,
              llmMs: 1200,
              toolMs: 300,
              durationMs: 1500,
              stopReason: "end_turn",
            },
            subagentChildren: [
              { id: "acp-agy-sub-2", mode: "continuable", label: "Worker 2", name: "worker" },
            ],
            subagentTiming: {
              settledMs: 4200,
              active: { since: 1000, through: 2000 },
              lastTurnCompleted: false,
            },
            subagentLabel: "Reviewer",
            subagentName: "code-reviewer",
            subagentCanCancel: true,
            session: {
              sessionId: "acp-agy-sub-1",
              engineId: "acp:agy",
              protocol: "acp",
              cwd: "/repo",
              state: "approval",
              archived: false,
              origin: "subagent",
              parentSessionId: "acp-agy-root",
            },
            engine: {
              engineId: "acp:agy",
              displayName: "Antigravity",
              protocol: "acp",
              tier: { id: "pro", name: "Pro" },
              quotaCooldownUntilMs: 999_999,
            },
          };
        }
        if (path.startsWith("/api/metis/acp/sessions/events?")) {
          return {
            session: {
              sessionId: "acp-agy-sub-1",
              driverId: "agy",
              driverName: "Antigravity",
              cwd: "/repo",
              state: "waiting_permission",
              archived: false,
              lastSeq: 6,
              pendingPermissions:
                mode === "route-404-empty-perms"
                  ? []
                  : [
                      {
                        requestId: "req-legacy",
                        toolName: "edit",
                        toolCallId: "tc-legacy",
                        options: [{ optionId: "allow_once", name: "Allow" }],
                      },
                    ],
              configOptions: [
                {
                  id: "thought_level",
                  name: "Effort",
                  currentValue: "high",
                  options: [{ value: "high", name: "High" }],
                },
              ],
              usage: {
                contextUsedTokens: 9000,
                systemTokens: 1000,
                toolsTokens: 200,
                messageTokens: 7800,
              },
              lastTelemetry: {
                turnId: "t-legacy",
                estimatedTokPerSec: 40,
                ttftMs: 180,
                llmMs: 900,
                toolDurationMs: 120,
                totalMs: 1020,
              },
              subagentChildren: [
                { id: "acp-agy-sub-child", mode: "one-shot", label: "Child" },
              ],
              subagentTiming: { settledMs: 800, lastTurnCompleted: true },
              subagentLabel: "Legacy Label",
              subagentName: "legacy-worker",
              subagentCanCancel: false,
            },
            engine: {
              id: "agy",
              displayName: "Antigravity",
              tier: { id: "pro", name: "Pro" },
              quotaCooldownUntilMs: 888_888,
            },
            events: [
              {
                seq: 5,
                timestampMs: 1000,
                event: { kind: "message_chunk", role: "assistant", text: "delta-5" },
              },
              {
                seq: 6,
                timestampMs: 1100,
                event: {
                  kind: "usage",
                  inputTokens: 100,
                  outputTokens: 50,
                  ttftMs: 120,
                  llmMs: 400,
                  toolDurationMs: 50,
                },
              },
            ],
          };
        }
        throw ROUTE_404_ERR(path);
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
  });

  try {
    // 1. Unified response preserves all 11 enriched fields
    const unified = await adapter.call<HostSessionEventsResponse>(
      "local-private",
      "runtime:sessionEvents",
      {
        nodeId: "local-private",
        sessionId: "acp-agy-sub-1",
        sinceSeq: 4,
        limit: 20,
      },
    );
    assert.equal(unified.ok, true);
    if (unified.ok) {
      const d = unified.data;
      assert.equal(d.pendingPermissions?.[0]?.requestId, "req-1");
      assert.equal(d.configOptions?.[0]?.id, "model");
      assert.equal(d.usage?.systemTokens, 1500);
      assert.equal(d.usage?.toolsTokens, 500);
      assert.equal(d.usage?.messageTokens, 6000);
      assert.equal(d.lastTelemetry?.ttftMs, 240);
      assert.equal(d.subagentChildren?.[0]?.id, "acp-agy-sub-2");
      assert.equal(d.subagentTiming?.settledMs, 4200);
      assert.equal(d.subagentLabel, "Reviewer");
      assert.equal(d.subagentName, "code-reviewer");
      assert.equal(d.subagentCanCancel, true);
      assert.equal(d.session?.parentSessionId, "acp-agy-root");
      assert.equal(d.engine?.quotaCooldownUntilMs, 999_999);
    }

    // 2. Route 404 fallback preserves all 11 enriched fields + limit/hasMore + event telemetry
    mode = "route-404";
    const fallback = await adapter.call<HostSessionEventsResponse>(
      "local-private",
      "runtime:sessionEvents",
      {
        nodeId: "local-private",
        sessionId: "acp-agy-sub-1",
        sinceSeq: 4,
        limit: 1,
      },
    );
    assert.equal(fallback.ok, true);
    if (fallback.ok) {
      const d = fallback.data;
      assert.equal(d.events.length, 1);
      assert.equal(d.hasMore, true);
      assert.equal(d.lastSeq, 5);
      assert.equal(d.pendingPermissions?.[0]?.requestId, "req-legacy");
      assert.equal(d.configOptions?.[0]?.id, "thought_level");
      assert.equal(d.usage?.systemTokens, 1000);
      assert.equal(d.usage?.toolsTokens, 200);
      assert.equal(d.usage?.messageTokens, 7800);
      assert.equal(d.lastTelemetry?.tokPerSec, 40);
      assert.equal(d.lastTelemetry?.toolMs, 120);
      assert.equal(d.subagentChildren?.[0]?.id, "acp-agy-sub-child");
      assert.equal(d.subagentTiming?.settledMs, 800);
      assert.equal(d.subagentLabel, "Legacy Label");
      assert.equal(d.subagentName, "legacy-worker");
      assert.equal(d.subagentCanCancel, false);
      assert.equal(d.session?.engineId, "acp:agy");
      assert.equal(d.engine?.engineId, "acp:agy");
      assert.equal(d.engine?.quotaCooldownUntilMs, 888_888);
    }

    // 3. Route 404 fallback preserves empty pendingPermissions: [] (so renderer clears stale approvals) and usage event telemetry
    mode = "route-404-empty-perms";
    const cleared = await adapter.call<HostSessionEventsResponse>(
      "local-private",
      "runtime:sessionEvents",
      {
        nodeId: "local-private",
        sessionId: "acp-agy-sub-1",
        sinceSeq: 5,
      },
    );
    assert.equal(cleared.ok, true);
    if (cleared.ok) {
      assert.deepEqual(cleared.data.pendingPermissions, []);
      assert.equal(cleared.data.events[0]?.kind, "usage");
      if (cleared.data.events[0]?.kind === "usage") {
        assert.equal(cleared.data.events[0].ttftMs, 120);
        assert.equal(cleared.data.events[0].llmMs, 400);
        assert.equal(cleared.data.events[0].toolMs, 50);
      }
    }

    // 4. Domain 404 does NOT fall back
    mode = "domain-404";
    const missing = await adapter.call("local-private", "runtime:sessionEvents", {
      nodeId: "local-private",
      sessionId: "acp-agy-missing",
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.code, "SESSION_NOT_FOUND");
  } finally {
    await adapter.dispose();
  }
});

test("7. resolveRuntimeSessionCwd / resolveAcpSessionCwd queries GET /api/metis/sessions first with 404 fallback only", async () => {
  assert.equal(resolveAcpSessionCwd, resolveRuntimeSessionCwd);

  const calls: string[] = [];
  let unifiedBehavior: "ok" | "route-404" | "domain-404" | "http-500" = "ok";
  const fake = createFakeHandle("local-private", {
    fetchJson: (path) => {
      calls.push(path);
      if (path === "/api/metis/sessions") {
        if (unifiedBehavior === "route-404") throw ROUTE_404_ERR(path);
        if (unifiedBehavior === "domain-404") {
          throw DOMAIN_404_ERR(path, "SESSION_NOT_FOUND");
        }
        if (unifiedBehavior === "http-500") {
          throw new Error("GET /api/metis/sessions failed: HTTP 500 Internal Error");
        }
        return {
          sessions: [{ sessionId: "acp-agy-1", cwd: "/repo/unified" }],
        };
      }
      if (path === "/api/metis/acp/sessions") {
        return {
          sessions: [{ sessionId: "acp-agy-1", cwd: "/repo/legacy" }],
        };
      }
      throw ROUTE_404_ERR(path);
    },
  });

  // Primary path hits only /api/metis/sessions
  assert.equal(
    await resolveRuntimeSessionCwd(fake.handle, "acp-agy-1"),
    "/repo/unified",
  );
  assert.deepEqual(calls, ["/api/metis/sessions"]);

  // Route 404 falls back to /api/metis/acp/sessions
  calls.length = 0;
  unifiedBehavior = "route-404";
  assert.equal(
    await resolveRuntimeSessionCwd(fake.handle, "acp-agy-1"),
    "/repo/legacy",
  );
  assert.deepEqual(calls, ["/api/metis/sessions", "/api/metis/acp/sessions"]);

  // Domain 404 does NOT fall back
  calls.length = 0;
  unifiedBehavior = "domain-404";
  assert.equal(await resolveRuntimeSessionCwd(fake.handle, "acp-agy-1"), undefined);
  assert.deepEqual(calls, ["/api/metis/sessions"]);

  // HTTP 500 does NOT fall back
  calls.length = 0;
  unifiedBehavior = "http-500";
  assert.equal(await resolveRuntimeSessionCwd(fake.handle, "acp-agy-1"), undefined);
  assert.deepEqual(calls, ["/api/metis/sessions"]);
});

test("8. models:select, archive/restore/delete/stop/setPermission, quotas return enriched unified fields + native-ipc retires 12 legacy api.acp.* channels while keeping 4 engine-admin channels", async () => {
  const legacyConfigBodies: Array<Record<string, unknown>> = [];
  let configRoute404 = false;

  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path, init) => {
        const body = init?.body
          ? (JSON.parse(String(init.body)) as Record<string, unknown>)
          : {};
        if (path === "/api/metis/sessions/config") {
          if (configRoute404) throw ROUTE_404_ERR(path);
          return {
            ok: true,
            sessionId: body.sessionId,
            model: body.model ?? "gemini-3-pro",
            configOptions: [
              { id: "mode", name: "Mode", currentValue: String(body.value ?? "code") },
            ],
            session: {
              sessionId: body.sessionId,
              engineId: "acp:agy",
              protocol: "acp",
              cwd: "/repo",
              state: "idle",
              archived: false,
            },
          };
        }
        if (path === "/api/metis/acp/sessions/config") {
          legacyConfigBodies.push(body);
          return {
            ok: true,
            configOptions: [{ id: body.configId, currentValue: body.value }],
          };
        }
        if (
          path === "/api/metis/sessions/archive" ||
          path === "/api/metis/sessions/restore" ||
          path === "/api/metis/sessions/delete"
        ) {
          return {
            ok: true,
            sessionId: body.sessionId,
            affectedSessionIds: [body.sessionId, `${body.sessionId}-child`],
            session: {
              sessionId: body.sessionId,
              engineId: "acp:agy",
              protocol: "acp",
              cwd: "/repo",
              state: path.endsWith("archive") ? "archived" : "idle",
              archived: path.endsWith("archive"),
            },
          };
        }
        if (path === "/api/metis/sessions/cancel") {
          return { ok: true, sessionId: body.sessionId, cancelled: true };
        }
        if (path === "/api/metis/sessions/permission-mode") {
          return { ok: true, sessionId: body.sessionId, mode: body.mode };
        }
        if (path === "/api/metis/runtime/quotas") {
          return {
            revision: init?.method === "POST" ? 11 : 10,
            quotas: [
              {
                sourceKey: "acp:agy",
                engineId: "agy",
                source: "cli_probe",
                status: "ok",
                fetchedAt: 1_700_000_000_000,
                pools: [],
              },
            ],
          };
        }
        throw ROUTE_404_ERR(path);
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
  });

  try {
    // models:select with generic configId+value returns enriched session + configOptions
    const cfgRes = await adapter.call<HostSessionConfigResponse>(
      "local-private",
      "models:select",
      {
        nodeId: "local-private",
        sessionId: "acp-agy-1",
        configId: "mode",
        value: "architect",
      },
    );
    assert.equal(cfgRes.ok, true);
    if (cfgRes.ok) {
      assert.equal(cfgRes.data.session?.sessionId, "acp-agy-1");
      assert.equal(cfgRes.data.configOptions?.[0]?.currentValue, "architect");
    }

    // models:select generic configId+value falls back to legacy ACP /config on 404
    configRoute404 = true;
    const cfgFallback = await adapter.call("local-private", "models:select", {
      nodeId: "local-private",
      sessionId: "acp-agy-1",
      configId: "mode",
      value: "architect",
    });
    assert.equal(cfgFallback.ok, true);
    assert.deepEqual(legacyConfigBodies, [
      { sessionId: "acp-agy-1", configId: "mode", value: "architect" },
    ]);

    // archive / restore / delete return enriched session + affectedSessionIds
    for (const method of ["sessions:archive", "sessions:restore", "sessions:delete"] as const) {
      const res = await adapter.call<HostSessionMutationResponse>(
        "local-private",
        method,
        { nodeId: "local-private", sessionId: "acp-agy-1" },
      );
      assert.equal(res.ok, true);
      if (res.ok) {
        assert.equal(res.data.session?.sessionId, "acp-agy-1");
        assert.deepEqual(res.data.affectedSessionIds, [
          "acp-agy-1",
          "acp-agy-1-child",
        ]);
      }
    }

    // stop, setPermission, quotas, quotaRefresh
    const stopRes = await adapter.call("local-private", "sessions:stop", {
      nodeId: "local-private",
      sessionId: "acp-agy-1",
    });
    assert.deepEqual(stopRes, {
      ok: true,
      data: { ok: true, sessionId: "acp-agy-1", cancelled: true },
    });

    const permRes = await adapter.call("local-private", "sessions:setPermission", {
      nodeId: "local-private",
      sessionId: "acp-agy-1",
      mode: "plan",
    });
    assert.deepEqual(permRes, {
      ok: true,
      data: { ok: true, sessionId: "acp-agy-1", mode: "plan" },
    });

    const qRes = await adapter.call<HostQuotasResponse>(
      "local-private",
      "runtime:quotas",
      { nodeId: "local-private" },
    );
    assert.equal(qRes.ok, true);
    if (qRes.ok) assert.equal(qRes.data.revision, 10);

    const qrRes = await adapter.call<HostQuotasResponse>(
      "local-private",
      "runtime:quotaRefresh",
      { nodeId: "local-private", sourceKey: "acp:agy", mode: "manual" },
    );
    assert.equal(qrRes.ok, true);
    if (qrRes.ok) assert.equal(qrRes.data.revision, 11);
  } finally {
    await adapter.dispose();
  }

  // Verify native-ipc registers runtime:sessions, allows optional nodeId on unified approval/lifecycle channels, and preserves all 12 legacy acp.* channels
  const dir = mkdtempSync(join(tmpdir(), "metis-unified-ipc-"));
  try {
    const configStore = new DesktopConfigStore(join(dir, "config.json"));
    const handlers = new Map<
      string,
      (_event: unknown, ...args: unknown[]) => unknown
    >();
    const ipcMain: NativeIpcMain = {
      handle(channel, listener) {
        handlers.set(channel, listener);
      },
      removeHandler(channel) {
        handlers.delete(channel);
      },
    };
    const calls: Array<{ nodeId: string; method: string; params: unknown }> = [];
    const snapshot: DesktopSnapshot = {
      generatedAt: 1,
      activeNodeId: "hub-node-1",
      nodes: SAMPLE_NODES,
      hubConfigured: false,
      localServerStatus: "running",
    };

    const ipc = registerNativeIpc({
      ipcMain,
      configStore,
      getSnapshot: () => snapshot,
      refreshNodes: async () => {},
      nodeRpc: {
        async call<T = unknown>(nodeId: string, method: string, params: unknown) {
          calls.push({ nodeId, method, params });
          return { ok: true, data: { nodeId, method } as T };
        },
      },
    });

    assert.ok(handlers.has(METIS_IPC_CHANNELS.runtimeSessions));

    // All 4 ACP engine-admin channels remain registered (ADR 0008)
    const engineAdminAcpChannels = [
      METIS_IPC_CHANNELS.acpEnginesList,
      METIS_IPC_CHANNELS.acpEngineConnect,
      METIS_IPC_CHANNELS.acpEngineDisconnect,
      METIS_IPC_CHANNELS.acpEngineCustom,
    ];
    for (const ch of engineAdminAcpChannels) {
      assert.ok(handlers.has(ch), `expected engine-admin channel ${ch} to stay intact`);
    }

    // All 12 legacy acp.* session/quota channels are retired
    const retiredLegacyAcpChannels = [
      "metis:acp:quota",
      "metis:acp:sessionsList",
      "metis:acp:sessionCreate",
      "metis:acp:sessionEvents",
      "metis:acp:sessionPrompt",
      "metis:acp:sessionConfig",
      "metis:acp:sessionCancel",
      "metis:acp:sessionPermission",
      "metis:acp:sessionClose",
      "metis:acp:sessionArchive",
      "metis:acp:sessionRestore",
      "metis:acp:sessionDelete",
    ];
    for (const ch of retiredLegacyAcpChannels) {
      assert.equal(handlers.has(ch), false, `expected retired channel ${ch} to be removed`);
    }

    // Optional nodeId falls back to activeNodeId on unified approval + lifecycle channels
    for (const ch of [
      METIS_IPC_CHANNELS.attentionRespondApproval,
      METIS_IPC_CHANNELS.sessionsArchive,
      METIS_IPC_CHANNELS.sessionsRestore,
      METIS_IPC_CHANNELS.sessionsDelete,
    ]) {
      const handler = handlers.get(ch)!;
      const res = await handler({}, { sessionId: "acp-agy-1", decision: "allow_once" });
      assert.deepEqual(res, {
        ok: true,
        data: { nodeId: "hub-node-1", method: ch.replace(/^metis:/, "") },
      });
    }

    ipc.dispose();
  } finally {
    safeRemoveTree(dir);
  }
});

test("10. runtime:sessionEvents legacy 404 fallback preserves session_message, system_notice, ineligible_detected, quota_update, and config_options", async () => {
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path) => {
        if (path.startsWith("/api/metis/sessions/events")) {
          throw ROUTE_404_ERR(path);
        }
        if (path.startsWith("/api/metis/acp/sessions/events")) {
          const qs = new URL(path, "http://127.0.0.1").searchParams;
          const sinceSeq = Number(qs.get("sinceSeq") ?? "0");
          return {
            session: {
              sessionId: "acp-agy-sub-1",
              driverId: "agy",
              cwd: "/repo",
              state: "running",
              origin: "subagent",
              parentSessionId: "acp-agy-parent",
              lastSeq: 6,
            },
            engine: { id: "agy", displayName: "Antigravity" },
            events:
              sinceSeq > 0
                ? [
                    {
                      seq: 6,
                      timestamp: 6000,
                      event: { kind: "session_message", text: "Incremental child reply" },
                    },
                  ]
                : [
                    {
                      seq: 1,
                      timestamp: 1000,
                      event: { kind: "session_message", text: "Delegated task" },
                    },
                    {
                      seq: 2,
                      timestamp: 2000,
                      event: {
                        kind: "config_options",
                        options: [
                          { id: "model", category: "model", currentValue: "gemini-3-pro" },
                          { id: "thought_level", category: "reasoning", currentValue: "high" },
                        ],
                      },
                    },
                    {
                      seq: 3,
                      timestamp: 3000,
                      event: { kind: "system_notice", label: "info", detail: "Synced" },
                    },
                    {
                      seq: 4,
                      timestamp: 4000,
                      event: { kind: "ineligible_detected", reason: "Plan required" },
                    },
                    {
                      seq: 5,
                      timestamp: 5000,
                      event: {
                        kind: "quota_update",
                        quota: {
                          capturedAtMs: 5000,
                          pools: [
                            {
                              poolId: "primary",
                              meters: [{ meterId: "m1", usedPercent: 40 }],
                            },
                          ],
                        },
                      },
                    },
                  ],
          };
        }
        throw ROUTE_404_ERR(path);
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
  });

  try {
    const initial = await adapter.call<HostSessionEventsResponse>(
      "local-private",
      "runtime:sessionEvents",
      { nodeId: "local-private", sessionId: "acp-agy-sub-1", sinceSeq: 0 },
    );
    assert.equal(initial.ok, true);
    if (initial.ok) {
      assert.deepEqual(
        initial.data.events.map((e) => e.kind),
        ["user_message", "state_change", "system_notice", "system_notice", "quota_update"],
      );
      const stateEv = initial.data.events[1];
      assert.equal(stateEv?.kind === "state_change" && stateEv.model, "gemini-3-pro");
      assert.equal(stateEv?.kind === "state_change" && stateEv.effort, "high");
      const ineligEv = initial.data.events[3];
      assert.equal(ineligEv?.kind === "system_notice" && ineligEv.label, "ineligible");
      const quotaEv = initial.data.events[4];
      assert.equal(
        quotaEv?.kind === "quota_update" && quotaEv.quota.pools[0]?.meters[0]?.usedPercent,
        40,
      );
    }

    const incremental = await adapter.call<HostSessionEventsResponse>(
      "local-private",
      "runtime:sessionEvents",
      { nodeId: "local-private", sessionId: "acp-agy-sub-1", sinceSeq: 5 },
    );
    assert.equal(incremental.ok, true);
    if (incremental.ok) {
      assert.equal(incremental.data.events.length, 1);
      assert.equal(incremental.data.events[0]?.kind, "assistant_message");
      if (incremental.data.events[0]?.kind === "assistant_message") {
        assert.equal(incremental.data.events[0].subagentRole, "child_reply");
      }
    }
  } finally {
    await adapter.dispose();
  }
});

test("runtime:sessionEvents forwards waitMs, includeMeta, and metaVersion through unified and legacy fallback paths", async () => {
  const fetches: string[] = [];
  let unified404 = false;
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path) => {
        fetches.push(path);
        if (path.startsWith("/api/metis/sessions/events?")) {
          if (unified404) throw ROUTE_404_ERR(path);
          return {
            sessionId: "acp-agy-lp",
            protocol: "acp",
            events: [],
            lastSeq: 10,
            hasMore: false,
            state: "idle",
            metaVersion: "mv-unified",
          };
        }
        if (path.startsWith("/api/metis/acp/sessions/events?")) {
          return {
            session: {
              sessionId: "acp-agy-lp",
              driverId: "agy",
              cwd: "/tmp",
              state: "idle",
              lastSeq: 10,
              permissionMode: "default",
            },
            events: [],
            metaVersion: "mv-legacy",
          };
        }
        throw ROUTE_404_ERR(path);
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
  });

  try {
    const unifiedRes = await adapter.call<HostSessionEventsResponse>(
      "local-private",
      "runtime:sessionEvents",
      {
        nodeId: "local-private",
        sessionId: "acp-agy-lp",
        sinceSeq: 10,
        limit: 50,
        waitMs: 15_000,
        includeMeta: false,
        metaVersion: "mv-prev",
      },
    );
    assert.equal(unifiedRes.ok, true);
    if (unifiedRes.ok) {
      assert.equal(unifiedRes.data.metaVersion, "mv-unified");
    }
    assert.equal(
      fetches[0],
      "/api/metis/sessions/events?sessionId=acp-agy-lp&sinceSeq=10&limit=50&waitMs=15000&includeMeta=0&metaVersion=mv-prev",
    );

    unified404 = true;
    const legacyRes = await adapter.call<HostSessionEventsResponse>(
      "local-private",
      "runtime:sessionEvents",
      {
        nodeId: "local-private",
        sessionId: "acp-agy-lp",
        sinceSeq: 10,
        waitMs: 12_000,
        includeMeta: false,
        metaVersion: "mv-prev",
      },
    );
    assert.equal(legacyRes.ok, true);
    if (legacyRes.ok) {
      assert.equal(legacyRes.data.metaVersion, "mv-legacy");
    }
    assert.equal(
      fetches[2],
      "/api/metis/acp/sessions/events?sessionId=acp-agy-lp&sinceSeq=10&waitMs=12000&includeMeta=0&metaVersion=mv-prev",
    );
  } finally {
    await adapter.dispose();
  }
});

test("runtime:sessionEvents legacy 404 fallback preserves M2/M3 plan, configOptions, pendingQuestions, compaction, notices, usage, turnTelemetry, and quota", async () => {
  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      fetchJson: (path) => {
        if (path.startsWith("/api/metis/sessions/events?")) {
          throw ROUTE_404_ERR(path);
        }
        if (path.startsWith("/api/metis/acp/sessions/events?")) {
          return {
            session: {
              sessionId: "acp-agy-m3",
              driverId: "agy",
              driverName: "Antigravity",
              cwd: "/tmp/proj",
              state: "waiting_elicitation",
              lastSeq: 6,
              permissionMode: "default",
              plan: {
                planId: "plan-1",
                title: "Ship M3",
                updatedAtMs: 5_000,
                entries: [
                  { id: "step-1", content: "Verify fallback", status: "in_progress", priority: "high" },
                ],
              },
              configOptions: [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select",
                  currentValue: "claude-4",
                  options: [
                    {
                      group: "Anthropic",
                      options: [{ value: "claude-4", name: "Claude 4" }],
                    },
                  ],
                },
              ],
              pendingElicitations: [
                {
                  requestId: "q-1",
                  sessionId: "acp-agy-m3",
                  mode: "form",
                  title: "Deploy target",
                  message: "Pick environment",
                  schema: {
                    type: "object",
                    properties: {
                      env: { type: "string", enum: ["staging", "prod"] },
                    },
                    required: ["env"],
                  },
                },
              ],
              usage: {
                contextUsedTokens: 12_000,
                contextWindowTokens: 200_000,
                thoughtTokens: 320,
                costUsd: 0.045,
                costCurrency: "usd",
              },
              lastTelemetry: {
                estimatedTokPerSec: 61.5,
                ttftMs: 180,
                llmMs: 900,
                toolDurationMs: 220,
                totalMs: 1_120,
                thinkingMs: 310,
                outputTokens: 410,
              },
            },
            engine: {
              id: "agy",
              displayName: "Antigravity",
              quota: {
                status: "ok",
                capturedAtMs: 5_500,
                pools: [
                  {
                    poolId: "primary",
                    state: "available",
                    meters: [{ meterId: "m1", remainingPercent: 80 }],
                  },
                ],
              },
            },
            events: [
              {
                seq: 1,
                timestamp: 5_001,
                event: {
                  kind: "plan",
                  planId: "plan-1",
                  entries: [{ content: "Verify fallback", status: "in_progress" }],
                },
              },
              {
                seq: 2,
                timestamp: 5_002,
                event: {
                  kind: "config_options",
                  options: [
                    { id: "model", name: "Model", category: "model", type: "select", currentValue: "claude-4" },
                  ],
                },
              },
              {
                seq: 3,
                timestamp: 5_003,
                event: {
                  kind: "question_request",
                  requestId: "q-1",
                  mode: "form",
                  title: "Deploy target",
                  message: "Pick environment",
                },
              },
              {
                seq: 4,
                timestamp: 5_004,
                event: {
                  kind: "compaction_update",
                  compactionId: "cmp-1",
                  status: "completed",
                  beforeTokens: 90_000,
                  afterTokens: 18_000,
                  summary: "Compacted context",
                },
              },
              {
                seq: 5,
                timestamp: 5_005,
                event: {
                  kind: "notice",
                  severity: "warning",
                  title: "Rate limit soon",
                  code: "RATE_LIMIT_WARN",
                  message: "Approaching burst quota",
                  actionUrl: "https://example.com/quota",
                },
              },
              {
                seq: 6,
                timestamp: 5_006,
                event: {
                  kind: "usage",
                  usage: {
                    thoughtTokens: 320,
                    costUsd: 0.045,
                    costCurrency: "usd",
                    inputTokens: 1000,
                    outputTokens: 410,
                  },
                },
              },
            ],
            metaVersion: "mv-m3-legacy",
          };
        }
        throw ROUTE_404_ERR(path);
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
  });

  try {
    const res = await adapter.call<HostSessionEventsResponse>(
      "local-private",
      "runtime:sessionEvents",
      { nodeId: "local-private", sessionId: "acp-agy-m3", sinceSeq: 0 },
    );
    assert.equal(res.ok, true);
    if (!res.ok) return;

    assert.equal(res.data.state, "question");
    assert.equal(res.data.plan?.planId, "plan-1");
    assert.equal(res.data.plan?.entries[0]?.content, "Verify fallback");
    assert.equal(res.data.configOptions?.[0]?.options?.[0]?.group, "Anthropic");
    assert.equal(res.data.pendingQuestions?.[0]?.requestId, "q-1");
    assert.equal(res.data.pendingQuestions?.[0]?.schema?.required?.[0], "env");
    assert.equal(res.data.usage?.thoughtTokens, 320);
    assert.equal(res.data.usage?.costUsd, 0.045);
    assert.equal(res.data.usage?.costCurrency, "USD");
    assert.equal(res.data.turnTelemetry?.tokPerSec, 61.5);
    assert.equal(res.data.turnTelemetry?.thinkingMs, 310);
    assert.equal(res.data.turnTelemetry?.outputTokens, 410);
    assert.equal(res.data.quota?.sourceKey, "acp:agy");
    assert.equal(res.data.quota?.pools[0]?.meters[0]?.remainingPercent, 80);

    const kinds = res.data.events.map((e) => e.kind);
    assert.deepEqual(kinds, [
      "plan_update",
      "state_change",
      "question_request",
      "compaction_update",
      "system_notice",
      "usage",
    ]);
    const stateEv = res.data.events[1];
    assert.equal(stateEv?.kind, "state_change");
    if (stateEv?.kind === "state_change") {
      assert.equal(stateEv.configOptions?.[0]?.currentValue, "claude-4");
    }
    const cmpEv = res.data.events[3];
    assert.equal(cmpEv?.kind, "compaction_update");
    if (cmpEv?.kind === "compaction_update") {
      assert.equal(cmpEv.beforeTokens, 90_000);
      assert.equal(cmpEv.afterTokens, 18_000);
    }
    const noticeEv = res.data.events[4];
    assert.equal(noticeEv?.kind, "system_notice");
    if (noticeEv?.kind === "system_notice") {
      assert.equal(noticeEv.severity, "warning");
      assert.equal(noticeEv.title, "Rate limit soon");
      assert.equal(noticeEv.code, "RATE_LIMIT_WARN");
      assert.equal(noticeEv.actionUrl, "https://example.com/quota");
    }
    const usageEv = res.data.events[5];
    assert.equal(usageEv?.kind, "usage");
    if (usageEv?.kind === "usage") {
      assert.equal(usageEv.thoughtTokens, 320);
      assert.equal(usageEv.costUsd, 0.045);
      assert.equal(usageEv.costCurrency, "USD");
    }
  } finally {
    await adapter.dispose();
  }
});

test("Stream C: sessions:create forwards workId to /api/metis/sessions and falls back to /api/metis/work/bind on legacy 404 nodes", async () => {
  const fetchCalls: Array<{
    path: string;
    method: string;
    body?: Record<string, unknown>;
  }> = [];
  let legacy404 = false;

  const fakePool = createFakePool((cfg) =>
    createFakeHandle(cfg.nodeId, {
      invoke: (service, method) => {
        if (service === "session" && method === "create") {
          return { sessionId: "dsh-legacy-work-1" };
        }
        return {};
      },
      fetchJson: (path, init) => {
        const method = init?.method ?? "GET";
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : undefined;
        fetchCalls.push({ path, method, body });

        if (path === "/api/metis/sessions" && method === "POST") {
          if (legacy404) throw ROUTE_404_ERR(path);
          return {
            ok: true,
            sessionId: "dsh-atomic-work-1",
            session: {
              sessionId: "dsh-atomic-work-1",
              engineId: "dsh",
              protocol: "dsh",
              cwd: "/repo/metis",
              workId: body?.workId,
              state: "idle",
              archived: false,
              capabilities: {
                supportsQueue: true,
                supportsSteer: true,
                supportsFork: true,
                supportsDelete: true,
                supportsResume: true,
                supportsQuestions: true,
                supportsPermissionModes: true,
                supportsTurnDiff: true,
                supportsSubagentCancel: true,
                supportsCompact: true,
              },
            },
          };
        }

        if (path === "/api/metis/acp/sessions" && method === "POST") {
          return {
            ok: true,
            sessionId: "acp-legacy-work-1",
            session: {
              sessionId: "acp-legacy-work-1",
              driverId: "agy",
              cwd: "/repo/metis",
              state: "idle",
            },
          };
        }

        if (path === "/api/metis/work/bind" && method === "POST") {
          return {
            ok: true,
            bound: true,
            sessionId: body?.sessionId,
            workId: body?.workId,
          };
        }

        throw ROUTE_404_ERR(path);
      },
    }),
  );

  const adapter = createNodeRpcAdapter({
    getNodes: () => SAMPLE_NODES,
    getConfig: () => SAMPLE_CONFIG,
    pool: fakePool.pool,
    exchangeCookie: async () => "dsh_sid=local",
  });

  try {
    // 1. Unified node forwards workId directly to POST /api/metis/sessions
    const unifiedRes = await adapter.call<{
      sessionId: string;
      session?: { workId?: string };
    }>("local-private", "sessions:create", {
      nodeId: "local-private",
      cwd: "/repo/metis",
      roleId: "planner",
      workId: "wrk_atomic_42",
    });
    assert.equal(unifiedRes.ok, true);
    if (unifiedRes.ok) {
      assert.equal(unifiedRes.data.session?.workId, "wrk_atomic_42");
    }
    const unifiedPost = fetchCalls.find(
      (c) => c.path === "/api/metis/sessions" && c.method === "POST",
    );
    assert.equal(unifiedPost?.body?.workId, "wrk_atomic_42");
    assert.equal(
      fetchCalls.some((c) => c.path === "/api/metis/work/bind"),
      false,
      "unified atomic bind must NOT make an extra /api/metis/work/bind call",
    );

    // 2. Legacy 404 node falls back to /api/metis/work/bind for both ACP and DSH
    legacy404 = true;
    const legacyAcp = await adapter.call<{
      sessionId: string;
      workId?: string;
      session?: { workId?: string };
    }>("local-private", "sessions:create", {
      nodeId: "local-private",
      provider: "acp:agy",
      cwd: "/repo/metis",
      workId: "wrk_legacy_acp",
    });
    assert.equal(legacyAcp.ok, true);
    if (legacyAcp.ok) {
      assert.equal(legacyAcp.data.sessionId, "acp-legacy-work-1");
      assert.equal(legacyAcp.data.session?.workId, "wrk_legacy_acp");
    }

    const legacyDsh = await adapter.call<{
      sessionId: string;
      workId?: string;
    }>("local-private", "sessions:create", {
      nodeId: "local-private",
      cwd: "/repo/metis",
      workId: "wrk_legacy_dsh",
    });
    assert.equal(legacyDsh.ok, true);
    if (legacyDsh.ok) {
      assert.equal(legacyDsh.data.sessionId, "dsh-legacy-work-1");
      assert.equal(legacyDsh.data.workId, "wrk_legacy_dsh");
    }

    const bindCalls = fetchCalls.filter((c) => c.path === "/api/metis/work/bind");
    assert.equal(bindCalls.length, 2);
    assert.equal(bindCalls[0]?.body?.workId, "wrk_legacy_acp");
    assert.equal(bindCalls[1]?.body?.workId, "wrk_legacy_dsh");
  } finally {
    await adapter.dispose();
  }
});
