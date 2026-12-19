import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type {
  HostEngineAuthStatus,
  HostRuntimeCapabilities,
  ProviderQuotaSnapshot,
} from "@metis/protocol/runtime";
import type { ElectronDesktopApi } from "../renderer/bridge/electron-ipc-types.ts";
import type {
  DesktopSnapshot,
  ExternalEngineInfo,
  HostNode,
  RendererBridge,
  SessionItem,
} from "../renderer/bridge/types.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.endsWith(".css") &&
      context.parentURL?.includes("/renderer/")
    ) {
      return {
        url: "data:text/javascript,export default {};",
        shortCircuit: true,
      };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z]+$/i.test(specifier) &&
      context.parentURL?.includes("/renderer/")
    ) {
      for (const ext of [".ts", ".tsx"]) {
        const candidate = new URL(`${specifier}${ext}`, context.parentURL);
        if (existsSync(fileURLToPath(candidate))) {
          return {
            url: pathToFileURL(fileURLToPath(candidate)).href,
            shortCircuit: true,
          };
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && url.endsWith(".tsx")) {
      const filePath = fileURLToPath(url);
      const source = readFileSync(filePath, "utf8");
      const compiled = ts.transpileModule(source, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
      });
      return {
        format: "module",
        source: compiled.outputText,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const {
  buildDynamicLoginCommand,
  extractSafeAuthUrls,
  formatAuthAccountBadge,
  mergeAuthTerminalOutput,
} = await import("../renderer/components/auth-display-utils.ts");
const { GlobalStatusBar } = await import(
  "../renderer/components/GlobalStatusBar.tsx"
);
const { StreamNoticeCard, isAuthRequiredNotice } = await import(
  "../renderer/components/StreamStatusItems.tsx"
);
const { ExternalEnginesSection } = await import(
  "../renderer/components/ExternalEnginesSection.tsx"
);
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { cloneDesktopSnapshotShallow } = await import(
  "../renderer/bridge/snapshot-clone.ts"
);
const { createElectronProviderActions } = await import(
  "../renderer/bridge/electron-provider-actions.ts"
);
const { quotaNodeSourceKey } = await import(
  "../renderer/bridge/quota-store.ts"
);

const NOW_MS = Date.parse("2026-12-19T10:00:00Z");

function makeHost(
  id = "local",
  name = "local-mac",
  overrides: Partial<HostNode> = {},
): HostNode {
  return {
    id,
    name,
    isLocal: id === "local",
    status: "online",
    lifecycle: "active",
    endpoint: "127.0.0.1:4190",
    projects: ["metis"],
    pendingCount: 0,
    runningCount: 0,
    ...overrides,
  };
}

function makeSession(
  id = "acp-agy-1",
  overrides: Partial<SessionItem> = {},
): SessionItem {
  return {
    id,
    title: `Session ${id}`,
    hostId: "local",
    hostName: "local-mac",
    isRemote: false,
    project: "metis",
    cwd: "/repo/metis",
    branch: "main",
    status: "idle",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    provider: "acp:agy",
    model: "gemini-2.5-pro",
    telemetry: {
      hostName: "local-mac",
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

test("auth-display-utils builds dynamic login commands, extracts only safe OAuth URLs, merges truncated vs delta terminal output, and formats account badges", () => {
  // 1. buildDynamicLoginCommand
  assert.equal(
    buildDynamicLoginCommand(
      { id: "claude", command: "claude", args: ["acp"] },
      { args: ["login", "--oauth"] },
    ),
    "claude login --oauth",
  );
  assert.equal(
    buildDynamicLoginCommand(
      { id: "agy", command: "agy", args: ["acp"] },
      undefined,
    ),
    "agy acp --login",
  );
  assert.equal(
    buildDynamicLoginCommand(
      { id: "custom", command: "/opt/my-cli", args: ["serve", "--auth flow"] },
      undefined,
    ),
    "/opt/my-cli serve '--auth flow'",
  );

  // 2. extractSafeAuthUrls blocks unsafe protocols and non-loopback http while keeping https and loopback http
  const rawTerminal = [
    "\u001b[34mOpen https://accounts.google.com/o/oauth2/v2/auth?client=123.\u001b[0m",
    "Callback at http://127.0.0.1:8765/callback?code=ok,",
    "Localhost http://localhost:4321/verify)",
    "Duplicate https://accounts.google.com/o/oauth2/v2/auth?client=123",
    "Evil http://evil.example.com/phish",
    "Bad javascript:alert(1) and file:///etc/passwd",
  ].join("\n");
  assert.deepEqual(extractSafeAuthUrls(rawTerminal), [
    "https://accounts.google.com/o/oauth2/v2/auth?client=123",
    "http://127.0.0.1:8765/callback?code=ok",
    "http://localhost:4321/verify",
  ]);

  // 3. mergeAuthTerminalOutput handles initial, incremental delta, empty, and truncated replace
  assert.equal(
    mergeAuthTerminalOutput("old", { output: "fresh", truncated: false }, false),
    "fresh",
  );
  assert.equal(
    mergeAuthTerminalOutput(
      "line1\n",
      { output: "line2\n", truncated: false },
      true,
    ),
    "line1\nline2\n",
  );
  assert.equal(
    mergeAuthTerminalOutput("line1\n", { output: "", truncated: false }, true),
    "line1\n",
  );
  assert.equal(
    mergeAuthTerminalOutput(
      "stale-prefix\n",
      { output: "retained-tail\n", truncated: true },
      true,
    ),
    "retained-tail\n",
  );

  // 4. formatAuthAccountBadge
  assert.equal(formatAuthAccountBadge(undefined), null);
  assert.equal(
    formatAuthAccountBadge({
      engineId: "agy",
      supported: true,
      state: "unauthenticated",
      accounts: [{ label: "Alice", email: "alice@example.com" }],
      authMethods: [],
      checkedAtMs: NOW_MS,
    }),
    null,
  );
  assert.equal(
    formatAuthAccountBadge({
      engineId: "agy",
      supported: true,
      state: "authenticated",
      accounts: [
        { label: "Old", email: "old@example.com", active: false },
        { label: "Alice", email: "alice@example.com", plan: "Pro", active: true },
      ],
      authMethods: [],
      checkedAtMs: NOW_MS,
    }),
    "alice@example.com",
  );
  assert.equal(
    formatAuthAccountBadge({
      engineId: "claude",
      supported: true,
      state: "authenticated",
      accounts: [{ label: "Max Plan", plan: "Max", active: true }],
      authMethods: [],
      checkedAtMs: NOW_MS,
    }),
    "Max Plan",
  );
});

test("GlobalStatusBar quota popover renders 立即登录 on auth_required and disables it when host is offline", () => {
  const authRequiredQuota: ProviderQuotaSnapshot = {
    sourceKey: "acp:agy",
    engineId: "agy",
    displayName: "Antigravity",
    source: "cli_probe",
    status: "auth_required",
    fetchedAt: NOW_MS - 5_000,
    pools: [],
    errorCode: "AUTH_REQUIRED",
    errorMessage: "请先完成 Antigravity 登录",
  };

  const onlineHost = makeHost("local", "local-mac", { status: "online" });
  const offlineHost = makeHost("local", "local-mac", { status: "offline" });
  const session = makeSession("acp-agy-1", { hostId: "local" });
  const quotaByNodeSource = {
    [quotaNodeSourceKey("local", "acp:agy")]: authRequiredQuota,
  };

  const onlineHtml = renderToStaticMarkup(
    React.createElement(GlobalStatusBar, {
      hosts: [onlineHost],
      activeHost: onlineHost,
      activeSession: session,
      quotaByNodeSource,
      zoomFactor: 1,
      theme: "dark",
      themePreference: "dark",
      pendingChord: null,
      escStopHint: false,
      nowMs: NOW_MS,
      initialOpenSlot: "quota",
      onSelectHost: () => {},
      onReconnectHost: () => {},
      onOpenSettings: () => {},
      onResetZoom: () => {},
      onToggleTheme: () => {},
      onSelectThemePreference: () => {},
      onOpenShortcuts: () => {},
      onRefreshQuota: () => {},
    }),
  );
  assert.match(onlineHtml, /data-testid="sb-quota-login-btn"/);
  assert.match(onlineHtml, /立即登录/);
  assert.doesNotMatch(
    onlineHtml,
    /<button[^>]*disabled=""[^>]*data-testid="sb-quota-login-btn"/,
  );

  const offlineHtml = renderToStaticMarkup(
    React.createElement(GlobalStatusBar, {
      hosts: [offlineHost],
      activeHost: offlineHost,
      activeSession: session,
      quotaByNodeSource,
      zoomFactor: 1,
      theme: "dark",
      themePreference: "dark",
      pendingChord: null,
      escStopHint: false,
      nowMs: NOW_MS,
      initialOpenSlot: "quota",
      onSelectHost: () => {},
      onReconnectHost: () => {},
      onOpenSettings: () => {},
      onResetZoom: () => {},
      onToggleTheme: () => {},
      onSelectThemePreference: () => {},
      onOpenShortcuts: () => {},
      onRefreshQuota: () => {},
    }),
  );
  assert.match(offlineHtml, /data-testid="sb-quota-login-btn"/);
  assert.match(
    offlineHtml,
    /<button[^>]*disabled=""[^>]*data-testid="sb-quota-login-btn"/,
  );
});

test("StreamNoticeCard renders 前往登录 for AUTH_REQUIRED notices when host is online and hides it when host is offline", () => {
  const authNote = {
    label: "认证失效",
    title: "需要重新登录",
    detail: "当前引擎会话未登录或凭证已过期。",
    severity: "error" as const,
    code: "AUTH_REQUIRED",
  };
  assert.equal(isAuthRequiredNotice(authNote), true);

  const onlineHtml = renderToStaticMarkup(
    React.createElement(StreamNoticeCard, {
      note: authNote,
      authTarget: { nodeId: "local", engineId: "agy" },
      hostOffline: false,
    }),
  );
  assert.match(onlineHtml, /data-testid="notice-login-btn"/);
  assert.match(onlineHtml, /前往登录/);

  const offlineHtml = renderToStaticMarkup(
    React.createElement(StreamNoticeCard, {
      note: authNote,
      authTarget: { nodeId: "local", engineId: "agy" },
      hostOffline: true,
    }),
  );
  assert.doesNotMatch(offlineHtml, /data-testid="notice-login-btn"/);
  assert.doesNotMatch(offlineHtml, /前往登录/);
});

test("ExternalEnginesSection renders account badge, dynamic terminal/agent login CTA, logout gate, and self-managed CLI fallback", () => {
  const snap = buildInitialLiveSnapshot();
  snap.hosts = [makeHost("local", "local-mac", { status: "online" })];
  snap.externalEnginesByNode = {
    local: [
      {
        id: "agy",
        displayName: "Antigravity",
        builtin: true,
        enabled: true,
        command: "agy",
        args: ["acp"],
        status: "ready",
        capabilities: { supportsAuthStatus: true, supportsLogout: true },
        authStatus: {
          engineId: "agy",
          supported: true,
          state: "authenticated",
          accounts: [
            {
              label: "Alice",
              email: "alice@example.com",
              plan: "Pro",
              active: true,
            },
          ],
          authMethods: [
            {
              id: "terminal-login",
              name: "终端 OAuth 登录",
              type: "terminal",
              args: ["acp", "--login"],
            },
          ],
          checkedAtMs: NOW_MS,
        },
      },
      {
        id: "custom-cli",
        displayName: "Custom CLI",
        builtin: false,
        enabled: true,
        command: "my-cli",
        args: ["acp"],
        status: "installed",
        capabilities: { supportsAuthStatus: false, supportsLogout: false },
      },
    ],
  };

  const stubBridge = {
    listExternalEngines: async () => ({
      ok: true,
      engines: snap.externalEnginesByNode.local!,
      hasEnabled: true,
    }),
    getEngineAuthStatus: async () => ({ ok: true }),
    authenticateEngine: async () => ({ ok: true }),
    logoutEngine: async () => ({ ok: true }),
  } as unknown as RendererBridge;

  // Focus agy -> expanded with terminal login CTA + logout button + account badge
  const agyHtml = renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      {
        value: {
          bridge: stubBridge,
          snapshot: snap,
          theme: "dark",
          setTheme: () => {},
        },
      },
      React.createElement(ExternalEnginesSection, {
        nodeId: "local",
        focusEngineId: "agy",
      }),
    ),
  );
  assert.match(agyHtml, /data-testid="engine-account-badge-agy"/);
  assert.match(agyHtml, /alice@example\.com/);
  assert.match(agyHtml, /在终端中一键登录/);
  assert.match(agyHtml, /data-testid="engine-logout-btn-agy"/);
  assert.match(agyHtml, /退出登录/);

  // Focus acp:agy (prefixed!) -> still matches agy cleanly
  const prefixedAgyHtml = renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      {
        value: {
          bridge: stubBridge,
          snapshot: snap,
          theme: "dark",
          setTheme: () => {},
        },
      },
      React.createElement(ExternalEnginesSection, {
        nodeId: "local",
        focusEngineId: "acp:agy",
      }),
    ),
  );
  assert.match(prefixedAgyHtml, /data-testid="engine-auth-panel-agy"/);
  assert.match(prefixedAgyHtml, /data-testid="engine-logout-btn-agy"/);

  // Focus custom-cli -> honest self-managed note, no dead login/logout buttons
  const customHtml = renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      {
        value: {
          bridge: stubBridge,
          snapshot: snap,
          theme: "dark",
          setTheme: () => {},
        },
      },
      React.createElement(ExternalEnginesSection, {
        nodeId: "local",
        focusEngineId: "custom-cli",
      }),
    ),
  );
  assert.match(customHtml, /data-testid="engine-self-managed-auth-custom-cli"/);
  assert.match(customHtml, /由外部 CLI 自行管理登录态/);
  assert.doesNotMatch(customHtml, /data-testid="engine-login-btn-custom-cli"/);
  assert.doesNotMatch(customHtml, /data-testid="engine-logout-btn-custom-cli"/);
});

test("snapshot-clone deep-clones engine.capabilities, engine.authStatus, and session.capabilities", () => {
  const state = buildInitialLiveSnapshot();
  const caps: HostRuntimeCapabilities = {
    supportsQueue: false,
    supportsSteer: false,
    supportsFork: true,
    supportsDelete: true,
    supportsResume: true,
    supportsQuestions: true,
    supportsPermissionModes: true,
    supportsTurnDiff: false,
    supportsSubagentCancel: true,
    supportsCompact: false,
    supportsAuthStatus: true,
    supportsLogout: true,
  };
  const authStatus: HostEngineAuthStatus = {
    engineId: "agy",
    supported: true,
    state: "authenticated",
    accounts: [{ id: "u1", label: "Alice", email: "alice@example.com", active: true }],
    authMethods: [
      { id: "m1", name: "CLI", type: "terminal", args: ["acp", "--login"] },
    ],
    checkedAtMs: NOW_MS,
  };
  const engine: ExternalEngineInfo = {
    id: "agy",
    displayName: "Antigravity",
    builtin: true,
    enabled: true,
    command: "agy",
    args: ["acp"],
    status: "ready",
    capabilities: { supportsAuthStatus: true, supportsLogout: true },
    authStatus,
    authMethods: [{ id: "m1", name: "CLI", type: "terminal", args: ["acp", "--login"] }],
  };
  state.externalEnginesByNode = { local: [engine] };
  state.sessions = [makeSession("acp-agy-1", { capabilities: caps })];

  const cloned = cloneDesktopSnapshotShallow(state);

  const clonedEngine = cloned.externalEnginesByNode.local![0]!;
  const clonedSession = cloned.sessions[0]!;
  assert.notEqual(clonedEngine.capabilities, engine.capabilities);
  assert.notEqual(clonedEngine.authStatus, engine.authStatus);
  assert.notEqual(clonedEngine.authStatus?.accounts[0], authStatus.accounts[0]);
  assert.notEqual(
    clonedEngine.authStatus?.authMethods[0]?.args,
    authStatus.authMethods[0]?.args,
  );
  assert.notEqual(clonedSession.capabilities, caps);

  // Mutating the clone does not leak back into source state
  (clonedEngine.capabilities as { supportsLogout?: boolean }).supportsLogout = false;
  (clonedEngine.authStatus!.accounts[0] as { label: string }).label = "Mutated";
  (clonedEngine.authStatus!.authMethods[0]!.args as string[]).push("--extra");
  (clonedSession.capabilities as { supportsFork: boolean }).supportsFork = false;

  assert.equal(engine.capabilities?.supportsLogout, true);
  assert.equal(engine.authStatus?.accounts[0]?.label, "Alice");
  assert.deepEqual(engine.authStatus?.authMethods[0]?.args, ["acp", "--login"]);
  assert.equal(state.sessions[0]!.capabilities?.supportsFork, true);
});

test("electron-provider-actions upserts authStatus, refreshes quota on authenticated transition, and clears stale quota on logout", async () => {
  const state = buildInitialLiveSnapshot();
  state.externalEnginesByNode = {
    local: [
      {
        id: "agy",
        displayName: "Antigravity",
        builtin: true,
        enabled: true,
        command: "agy",
        args: ["acp"],
        status: "auth_required",
        capabilities: { supportsAuthStatus: true, supportsLogout: true },
        authStatus: {
          engineId: "agy",
          supported: true,
          state: "unauthenticated",
          accounts: [],
          authMethods: [{ id: "agent", name: "OAuth", type: "agent" }],
          checkedAtMs: NOW_MS - 1_000,
        },
      },
    ],
  };
  state.quotaByNodeSource = {
    [quotaNodeSourceKey("local", "acp:agy")]: {
      sourceKey: "acp:agy",
      engineId: "agy",
      source: "cli_probe",
      status: "ok",
      fetchedAt: NOW_MS - 1_000,
      pools: [],
    },
  };

  const quotaRefreshCalls: Array<{ sourceKey?: string; mode?: string }> = [];
  let emitCount = 0;
  let logoutBusy = false;

  const api: ElectronDesktopApi = {
    acp: {
      enginesList: async () => ({
        ok: true,
        data: { engines: state.externalEnginesByNode.local, hasEnabled: true },
      }),
      engineConnect: async () => ({ ok: true }),
      engineDisconnect: async () => ({ ok: true }),
      engineCustom: async () => ({ ok: true }),
    },
    runtime: {
      engines: async () => ({ ok: true, data: { engines: [] } }),
      sessionEvents: async () => ({ ok: true }),
      quotaRefresh: async (req) => {
        quotaRefreshCalls.push({ sourceKey: req.sourceKey, mode: req.mode });
        return { ok: true, data: { quotas: [], revision: 1 } };
      },
      engineAuthenticate: async () => ({
        ok: true,
        data: {
          ok: true,
          supported: true,
          mode: "agent",
          status: {
            engineId: "agy",
            supported: true,
            state: "authenticated",
            accounts: [{ label: "alice@example.com", active: true }],
            authMethods: [],
            checkedAtMs: NOW_MS,
          },
        },
      }),
      engineLogout: async () =>
        logoutBusy
          ? {
              ok: false,
              code: "ENGINE_BUSY",
              error: "该引擎有正在运行的会话，请先停止会话后再退出登录",
            }
          : {
              ok: true,
              data: {
                ok: true,
                supported: true,
                status: {
                  engineId: "agy",
                  supported: true,
                  state: "unauthenticated",
                  accounts: [],
                  authMethods: [],
                  checkedAtMs: NOW_MS + 100,
                },
              },
            },
    },
  };

  const actions = createElectronProviderActions({
    api,
    state,
    emit: () => {
      emitCount += 1;
    },
    recordError: () => {
      assert.fail("auth actions should not pollute ScopedErrorStore");
    },
  });

  // 1. Authenticate -> transitions to authenticated, updates auth_required->ready & triggers non-blocking auto quota refresh
  const authRes = await actions.authenticateEngine!("local", "agy", "agent");
  assert.equal(authRes.ok, true);
  assert.equal(
    state.externalEnginesByNode.local![0]!.authStatus?.state,
    "authenticated",
  );
  assert.equal(state.externalEnginesByNode.local![0]!.status, "ready");
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(quotaRefreshCalls, [{ sourceKey: "acp:agy", mode: "auto" }]);
  assert.ok(emitCount > 0);

  // Re-seed quota to verify logout clears it
  state.quotaByNodeSource[quotaNodeSourceKey("local", "acp:agy")] = {
    sourceKey: "acp:agy",
    engineId: "agy",
    source: "cli_probe",
    status: "ok",
    fetchedAt: NOW_MS,
    pools: [],
  };

  // 2. Busy logout returns clear ENGINE_BUSY error without clearing quota
  logoutBusy = true;
  const busyRes = await actions.logoutEngine!("local", "agy");
  assert.equal(busyRes.ok, false);
  assert.equal(busyRes.code, "ENGINE_BUSY");
  assert.match(busyRes.error ?? "", /正在运行的会话/);
  assert.ok(state.quotaByNodeSource[quotaNodeSourceKey("local", "acp:agy")]);

  // 3. Successful logout clears stale quota and updates authStatus to unauthenticated + status to auth_required
  logoutBusy = false;
  const logoutRes = await actions.logoutEngine!("local", "agy");
  assert.equal(logoutRes.ok, true);
  assert.equal(
    state.quotaByNodeSource[quotaNodeSourceKey("local", "acp:agy")],
    undefined,
  );
  assert.equal(
    state.externalEnginesByNode.local![0]!.authStatus?.state,
    "unauthenticated",
  );
  assert.equal(state.externalEnginesByNode.local![0]!.status, "auth_required");
});
