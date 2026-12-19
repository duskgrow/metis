import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type {
  HostSessionEventsResponse,
  ProviderQuotaSnapshot,
} from "@metis/protocol/runtime";
import type {
  DesktopSnapshot,
  ExternalEngineInfo,
  HostNode,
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

const { buildInitialLiveSnapshot, hydrateNodeModelsAndSettings } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { applyMetisSessionEventsToDesktopState } = await import(
  "../renderer/bridge/runtime-events.ts"
);
const { createAcpSessionPoller } = await import(
  "../renderer/bridge/electron-acp.ts"
);
const { createElectronProviderActions } = await import(
  "../renderer/bridge/electron-provider-actions.ts"
);
const { quotaNodeSourceKey, resolveSessionQuotaSourceKey } = await import(
  "../renderer/bridge/quota-store.ts"
);
const { GlobalStatusBar } = await import(
  "../renderer/components/GlobalStatusBar.tsx"
);
const { ProviderGlyph, resolveProviderGlyphKind } = await import(
  "../renderer/components/ProviderGlyph.tsx"
);
const { resolveQuotaPopoverKeyAction } = await import(
  "../renderer/components/quota-display-utils.ts"
);
const { createDesktopCommands } = await import(
  "../renderer/useDesktopCommands.ts"
);

const NOW_MS = Date.parse("2026-12-18T12:00:00Z");

function makeHost(
  id: string,
  name: string,
  overrides: Partial<HostNode> = {},
): HostNode {
  return {
    id,
    name,
    isLocal: id === "local",
    status: "online",
    lifecycle: "active",
    endpoint: id === "local" ? "127.0.0.1:4190" : `https://${id}.example`,
    projects: ["metis"],
    pendingCount: 0,
    runningCount: 0,
    ...overrides,
  };
}

function makeSession(
  id: string,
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

function makeQuotaSnapshot(
  overrides: Partial<ProviderQuotaSnapshot> = {},
): ProviderQuotaSnapshot {
  return {
    sourceKey: "acp:agy",
    engineId: "agy",
    displayName: "Antigravity",
    source: "cli_probe",
    status: "ok",
    fetchedAt: NOW_MS - 30_000,
    capturedAtMs: NOW_MS - 30_000,
    tier: { id: "pro", name: "Pro" },
    pools: [
      {
        poolId: "claude-sonnet",
        label: "Claude Sonnet",
        state: "available",
        models: ["claude-sonnet-4-6"],
        meters: [
          {
            meterId: "5h",
            window: "PT5H",
            remainingPercent: 45,
            resetsAt: new Date(NOW_MS + 90 * 60_000).toISOString(),
            status: "ok",
          },
        ],
      },
      {
        poolId: "gemini-pro",
        label: "Gemini Pro",
        state: "available",
        models: ["gemini-2.5-pro"],
        meters: [
          {
            meterId: "5h",
            window: "PT5H",
            remainingPercent: 78,
            resetsAt: new Date(NOW_MS + (2 * 60 + 14) * 60_000).toISOString(),
            status: "ok",
          },
        ],
      },
    ],
    ...overrides,
  };
}

function renderStatusBar(
  props: Partial<React.ComponentProps<typeof GlobalStatusBar>>,
): string {
  const localHost = makeHost("local", "local-mac", { isLocal: true });
  const remoteHost = makeHost("nix-home", "nix-home", { isLocal: false });
  return renderToStaticMarkup(
    React.createElement(GlobalStatusBar, {
      hosts: [localHost, remoteHost],
      activeHost: localHost,
      activeSession: makeSession("acp-agy-1"),
      quotaByNodeSource: {},
      zoomFactor: 1,
      theme: "dark",
      themePreference: "dark",
      pendingChord: null,
      escStopHint: false,
      nowMs: NOW_MS,
      onSelectHost: () => {},
      onReconnectHost: () => {},
      onOpenSettings: () => {},
      onResetZoom: () => {},
      onToggleTheme: () => {},
      onSelectThemePreference: () => {},
      onOpenShortcuts: () => {},
      onRefreshQuota: () => {},
      ...props,
    }),
  );
}

// ---------------------------------------------------------------------------
// 1. Multi-host Store Isolation, runtime-events, hydrate, poller, actions
// ---------------------------------------------------------------------------

test("multi-host quota isolation via `${nodeId}::${sourceKey}` across runtime-events, hydrate, poller, and provider actions", async () => {
  const state: DesktopSnapshot = buildInitialLiveSnapshot();
  const localHost = makeHost("local", "local-mac", { isLocal: true });
  const remoteHost = makeHost("nix-home", "nix-home", { isLocal: false });
  state.hosts = [localHost, remoteHost];
  state.sessions = [
    makeSession("acp-agy-local", { hostId: "local", provider: "acp:agy" }),
    makeSession("acp-agy-remote", {
      hostId: "nix-home",
      hostName: "nix-home",
      isRemote: true,
      provider: "acp:agy",
    }),
  ];

  // A. runtime-events quota_update isolates local vs remote under `${nodeId}::${sourceKey}`
  const localQuota = makeQuotaSnapshot({
    pools: [
      {
        poolId: "gemini-pro",
        label: "Gemini Pro",
        state: "available",
        meters: [{ meterId: "5h", remainingPercent: 82, status: "ok" }],
      },
    ],
  });
  const remoteQuota = makeQuotaSnapshot({
    pools: [
      {
        poolId: "gemini-pro",
        label: "Gemini Pro",
        state: "available",
        meters: [{ meterId: "5h", remainingPercent: 14, status: "warning" }],
      },
    ],
  });

  const localResp: HostSessionEventsResponse = {
    sessionId: "acp-agy-local",
    protocol: "acp",
    lastSeq: 1,
    hasMore: false,
    events: [
      {
        seq: 1,
        sessionId: "acp-agy-local",
        protocol: "acp",
        timestampMs: NOW_MS,
        kind: "quota_update",
        quota: localQuota,
      },
    ],
  };
  const remoteResp: HostSessionEventsResponse = {
    sessionId: "acp-agy-remote",
    protocol: "acp",
    lastSeq: 1,
    hasMore: false,
    events: [
      {
        seq: 1,
        sessionId: "acp-agy-remote",
        protocol: "acp",
        timestampMs: NOW_MS,
        kind: "quota_update",
        quota: remoteQuota,
      },
    ],
  };

  const r1 = applyMetisSessionEventsToDesktopState(state, "local", localResp);
  const r2 = applyMetisSessionEventsToDesktopState(
    state,
    "nix-home",
    remoteResp,
  );
  assert.equal(r1.changed, true);
  assert.equal(r2.changed, true);
  assert.equal(
    state.quotaByNodeSource[quotaNodeSourceKey("local", "acp:agy")]?.pools[0]
      ?.meters[0]?.remainingPercent,
    82,
  );
  assert.equal(
    state.quotaByNodeSource[quotaNodeSourceKey("nix-home", "acp:agy")]?.pools[0]
      ?.meters[0]?.remainingPercent,
    14,
  );
  assert.equal(
    resolveSessionQuotaSourceKey(state.sessions[0], state.quotaByNodeSource),
    "acp:agy",
  );

  // B. hydrateNodeModelsAndSettings stores externalEnginesByNode & populates quotaByNodeSource via runtime:quotas
  const agyEngine: ExternalEngineInfo = {
    id: "agy",
    displayName: "Antigravity",
    builtin: true,
    enabled: true,
    command: "agy",
    args: ["acp"],
    status: "ready",
  };
  await hydrateNodeModelsAndSettings(
    {
      acp: {
        enginesList: async () => ({ ok: true, data: { engines: [agyEngine] } }),
        engineConnect: async () => ({ ok: true }),
        engineDisconnect: async () => ({ ok: true }),
        engineCustom: async () => ({ ok: true }),
        quota: async () => ({ ok: true }),
        sessionsList: async () => ({ ok: true }),
        sessionCreate: async () => ({ ok: true }),
        sessionEvents: async () => ({ ok: true }),
        sessionPrompt: async () => ({ ok: true }),
        sessionConfig: async () => ({ ok: true }),
        sessionCancel: async () => ({ ok: true }),
        sessionPermission: async () => ({ ok: true }),
        sessionClose: async () => ({ ok: true }),
      },
      runtime: {
        engines: async () => ({ ok: true, data: { engines: [] } }),
        quotas: async () => ({
          ok: true,
          data: {
            revision: 4,
            quotas: [
              makeQuotaSnapshot({
                pools: [
                  {
                    poolId: "gemini-pro",
                    label: "Gemini Pro",
                    state: "available",
                    meters: [
                      { meterId: "5h", remainingPercent: 64, status: "ok" },
                    ],
                  },
                ],
              }),
            ],
          },
        }),
        sessionEvents: async () => ({
          ok: true,
          data: {
            sessionId: "x",
            protocol: "acp",
            events: [],
            lastSeq: 0,
            hasMore: false,
          },
        }),
      },
    },
    state,
    "local",
  );
  assert.equal(state.externalEnginesByNode["local"]?.length, 1);
  assert.equal(
    state.quotaByNodeSource["local::acp:agy"]?.pools[0]?.meters[0]
      ?.remainingPercent,
    64,
  );
  // Remote host untouched!
  assert.equal(
    state.quotaByNodeSource["nix-home::acp:agy"]?.pools[0]?.meters[0]
      ?.remainingPercent,
    14,
  );

  // C. createAcpSessionPoller updates quotaByNodeSource from both quota_update event and res.data.engine.quota
  let emitCount = 0;
  const poller = createAcpSessionPoller({
    api: {
      acp: {
        enginesList: async () => ({ ok: true }),
        engineConnect: async () => ({ ok: true }),
        engineDisconnect: async () => ({ ok: true }),
        engineCustom: async () => ({ ok: true }),
        quota: async () => ({ ok: true }),
        sessionsList: async () => ({ ok: true }),
        sessionCreate: async () => ({ ok: true }),
        sessionEvents: async () => ({
          ok: true,
          data: {
            session: {
              sessionId: "acp-agy-local",
              driverId: "agy",
              state: "idle",
              lastSeq: 2,
            },
            events: [
              {
                seq: 2,
                timestamp: NOW_MS + 10_000,
                event: {
                  kind: "quota_update",
                  driverId: "agy",
                  displayName: "Antigravity",
                  fetchedAt: NOW_MS + 10_000,
                  snapshot: {
                    source: "cli_probe",
                    capturedAtMs: NOW_MS + 10_000,
                    pools: [
                      {
                        poolId: "gemini-pro",
                        label: "Gemini Pro",
                        state: "available",
                        meters: [
                          {
                            meterId: "5h",
                            usedPercent: 40,
                            status: "ok",
                          },
                        ],
                      },
                    ],
                  },
                },
              },
            ],
            engine: {
              ...agyEngine,
              quota: {
                source: "cli_probe",
                capturedAtMs: NOW_MS + 5_000, // older than event, should not clobber!
                pools: [
                  {
                    poolId: "gemini-pro",
                    label: "Gemini Pro",
                    state: "available",
                    meters: [{ meterId: "5h", usedPercent: 50, status: "ok" }],
                  },
                ],
              },
            },
          },
        }),
        sessionPrompt: async () => ({ ok: true }),
        sessionConfig: async () => ({ ok: true }),
        sessionCancel: async () => ({ ok: true }),
        sessionPermission: async () => ({ ok: true }),
        sessionClose: async () => ({ ok: true }),
      },
    },
    state,
    emit: () => {
      emitCount += 1;
    },
    now: () => NOW_MS + 10_000,
  });
  await poller.pollOnce("local", "acp-agy-local");
  poller.dispose();
  assert.ok(emitCount > 0);
  assert.equal(
    state.quotaByNodeSource["local::acp:agy"]?.pools[0]?.meters[0]
      ?.remainingPercent,
    60,
  );

  // D. refreshQuota sets refreshing: true optimistically, replaces with server response, and resets refreshing in finally even on error
  const observedRefreshingStates: Array<boolean | undefined> = [];
  let shouldFailRefresh = false;
  const actions = createElectronProviderActions({
    api: {
      runtime: {
        engines: async () => ({ ok: true, data: { engines: [] } }),
        sessionEvents: async () => ({
          ok: true,
          data: {
            sessionId: "x",
            protocol: "acp",
            events: [],
            lastSeq: 0,
            hasMore: false,
          },
        }),
        quotaRefresh: async () => {
          if (shouldFailRefresh) {
            return { ok: false, error: "timeout" };
          }
          return {
            ok: true,
            data: {
              revision: 9,
              quotas: [
                makeQuotaSnapshot({
                  fetchedAt: NOW_MS + 20_000,
                  pools: [
                    {
                      poolId: "gemini-pro",
                      label: "Gemini Pro",
                      state: "available",
                      meters: [
                        { meterId: "5h", remainingPercent: 55, status: "ok" },
                      ],
                    },
                  ],
                }),
              ],
            },
          };
        },
      },
    },
    state,
    emit: () => {
      observedRefreshingStates.push(
        state.quotaByNodeSource["local::acp:agy"]?.refreshing,
      );
    },
    recordError: () => {},
  });

  await actions.refreshQuota("local", "acp:agy", "manual");
  assert.equal(observedRefreshingStates[0], true);
  assert.equal(
    Boolean(state.quotaByNodeSource["local::acp:agy"]?.refreshing),
    false,
  );
  assert.equal(
    state.quotaByNodeSource["local::acp:agy"]?.pools[0]?.meters[0]
      ?.remainingPercent,
    55,
  );

  observedRefreshingStates.length = 0;
  shouldFailRefresh = true;
  await actions.refreshQuota("local", "acp:agy", "manual");
  assert.equal(observedRefreshingStates[0], true);
  assert.equal(
    Boolean(state.quotaByNodeSource["local::acp:agy"]?.refreshing),
    false,
  );
});

// ---------------------------------------------------------------------------
// 2. GlobalStatusBar Direction A Rendering Across All States
// ---------------------------------------------------------------------------

test("GlobalStatusBar Direction A hides slot for non-quota sessions and renders all 6+ honest states", () => {
  // 1. No active session or non-quota session => zero placeholder or dangling divider rendered
  const noSessionHtml = renderStatusBar({ activeSession: null });
  assert.equal(noSessionHtml.includes('data-testid="sb-quota-slot"'), false);
  assert.equal(noSessionHtml.includes('data-testid="sb-quota-divider"'), false);

  const nonQuotaSessionHtml = renderStatusBar({
    activeSession: makeSession("s-dsh-1", { provider: "deepseek" }),
    quotaByNodeSource: { "local::acp:agy": makeQuotaSnapshot() },
  });
  assert.equal(
    nonQuotaSessionHtml.includes('data-testid="sb-quota-slot"'),
    false,
  );
  assert.equal(
    nonQuotaSessionHtml.includes('data-testid="sb-quota-divider"'),
    false,
  );

  // 2. Healthy (>20%): monochrome ProviderGlyph, has .sb-shed-2 on anchor & divider, shows 78%
  const healthyHtml = renderStatusBar({
    quotaByNodeSource: { "local::acp:agy": makeQuotaSnapshot() },
  });
  assert.match(healthyHtml, /data-testid="sb-quota-anchor"/);
  assert.match(healthyHtml, /class="sb-anchor sb-shed-2"/);
  assert.match(
    healthyHtml,
    /class="sb-divider sb-shed-2" aria-hidden="true" data-testid="sb-quota-divider"/,
  );
  assert.match(healthyHtml, /data-quota-mode="ready"/);
  assert.match(healthyHtml, /data-provider-glyph="agy"/);
  assert.equal(healthyHtml.includes("sb-quota-ring"), false);
  assert.match(healthyHtml, />78%</);
  assert.equal(healthyHtml.includes("sb-quota-warning"), false);
  assert.equal(healthyHtml.includes("sb-quota-danger"), false);

  // 2b. Loading (no pools yet): Loader2 spinner, .sb-shed-2 on anchor & divider
  const loadingHtml = renderStatusBar({
    quotaByNodeSource: {
      "local::acp:agy": makeQuotaSnapshot({
        pools: [],
        refreshing: true,
      }),
    },
  });
  assert.match(loadingHtml, /class="sb-anchor sb-shed-2"/);
  assert.match(
    loadingHtml,
    /class="sb-divider sb-shed-2" aria-hidden="true" data-testid="sb-quota-divider"/,
  );
  assert.match(loadingHtml, /data-quota-mode="loading"/);
  assert.match(loadingHtml, /sb-quota-spin/);

  // 3. Warning (<=20% and >5%): warning class, ProviderGlyph, NO .sb-shed-* on anchor or divider, shows countdown
  const warningHtml = renderStatusBar({
    quotaByNodeSource: {
      "local::acp:agy": makeQuotaSnapshot({
        pools: [
          {
            poolId: "gemini-pro",
            label: "Gemini Pro",
            state: "available",
            models: ["gemini-2.5-pro"],
            meters: [
              {
                meterId: "5h",
                window: "PT5H",
                remainingPercent: 18,
                resetsAt: new Date(NOW_MS + 72 * 60_000).toISOString(),
                status: "warning",
              },
            ],
          },
        ],
      }),
    },
  });
  assert.match(warningHtml, /class="sb-anchor" data-testid="sb-quota-anchor"/);
  assert.match(
    warningHtml,
    /class="sb-divider" aria-hidden="true" data-testid="sb-quota-divider"/,
  );
  assert.equal(warningHtml.includes("sb-shed-2"), false);
  assert.match(warningHtml, /sb-quota-warning/);
  assert.match(warningHtml, /data-provider-glyph="agy"/);
  assert.match(warningHtml, />18%</);
  assert.match(warningHtml, /1h12m/);

  // 4. Danger (<=5% / 0% / exhausted): danger class, ProviderGlyph, NO .sb-shed-* on anchor or divider, shows 0% + 42m
  const dangerHtml = renderStatusBar({
    quotaByNodeSource: {
      "local::acp:agy": makeQuotaSnapshot({
        pools: [
          {
            poolId: "gemini-pro",
            label: "Gemini Pro",
            state: "exhausted",
            models: ["gemini-2.5-pro"],
            meters: [
              {
                meterId: "5h",
                window: "PT5H",
                remainingPercent: 0,
                resetsAt: new Date(NOW_MS + 42 * 60_000).toISOString(),
                status: "exceeded",
              },
            ],
          },
        ],
      }),
    },
  });
  assert.match(dangerHtml, /class="sb-anchor" data-testid="sb-quota-anchor"/);
  assert.match(
    dangerHtml,
    /class="sb-divider" aria-hidden="true" data-testid="sb-quota-divider"/,
  );
  assert.match(dangerHtml, /sb-quota-danger/);
  assert.match(dangerHtml, /data-provider-glyph="agy"/);
  assert.match(dangerHtml, />0%</);
  assert.match(dangerHtml, /42m/);

  // 5. Unavailable: monochrome ProviderGlyph .sb-shed-2, shows 不可用, NEVER 0%!
  const unavailableHtml = renderStatusBar({
    initialOpenSlot: "quota",
    quotaByNodeSource: {
      "local::acp:agy": makeQuotaSnapshot({
        status: "ok",
        pools: [
          {
            poolId: "gemini-pro",
            label: "Gemini Pro",
            state: "unavailable",
            models: ["gemini-2.5-pro"],
            meters: [
              {
                meterId: "5h",
                window: "PT5H",
                status: "unavailable",
              },
            ],
          },
        ],
      }),
    },
  });
  assert.match(unavailableHtml, /class="sb-anchor sb-shed-2"/);
  assert.match(
    unavailableHtml,
    /class="sb-divider sb-shed-2" aria-hidden="true" data-testid="sb-quota-divider"/,
  );
  assert.match(unavailableHtml, /data-quota-mode="unavailable"/);
  assert.match(unavailableHtml, /data-provider-glyph="agy"/);
  assert.match(unavailableHtml, /不可用/);
  assert.equal(unavailableHtml.includes(">0%<"), false);
  // No progress bar rendered for unavailable meter
  assert.equal(unavailableHtml.includes("sb-quota-bar-track"), false);

  // 6. Informational / BYOK / PAYG: monochrome ProviderGlyph .sb-shed-2, PAYG, no fake bar in popover
  const infoHtml = renderStatusBar({
    initialOpenSlot: "quota",
    quotaByNodeSource: {
      "local::acp:agy": makeQuotaSnapshot({
        tier: { id: "payg", name: "Pay-As-You-Go" },
        pools: [
          {
            poolId: "payg",
            label: "PAYG",
            description: "按实际 API 用量计费，无固定窗口配额限制。",
            informational: true,
            state: "unavailable",
            meters: [],
          },
        ],
      }),
    },
  });
  assert.match(infoHtml, /class="sb-anchor sb-shed-2"/);
  assert.match(
    infoHtml,
    /class="sb-divider sb-shed-2" aria-hidden="true" data-testid="sb-quota-divider"/,
  );
  assert.match(infoHtml, /data-quota-mode="informational"/);
  assert.match(infoHtml, /data-provider-glyph="agy"/);
  assert.match(infoHtml, />PAYG</);
  assert.match(infoHtml, /按实际 API 用量计费/);
  assert.equal(infoHtml.includes("sb-quota-bar-track"), false);

  // 7. Auth required & Error: warning class, NO .sb-shed-* on anchor or divider, safe https link only
  const authHtml = renderStatusBar({
    initialOpenSlot: "quota",
    quotaByNodeSource: {
      "local::acp:agy": makeQuotaSnapshot({
        status: "auth_required",
        pools: [],
        errorCode: "AUTH_REQUIRED",
        errorMessage: "请先执行 agy acp --login",
        verificationUrl: "https://example.com/auth-help",
      }),
    },
  });
  assert.match(authHtml, /class="sb-anchor" data-testid="sb-quota-anchor"/);
  assert.match(
    authHtml,
    /class="sb-divider" aria-hidden="true" data-testid="sb-quota-divider"/,
  );
  assert.match(authHtml, /sb-quota-warning/);
  assert.match(authHtml, />需登录</);
  assert.match(authHtml, /重试 \(r\)/);
  assert.match(authHtml, /href="https:\/\/example\.com\/auth-help"/);

  const unsafeUrlHtml = renderStatusBar({
    initialOpenSlot: "quota",
    quotaByNodeSource: {
      "local::acp:agy": makeQuotaSnapshot({
        status: "unavailable",
        pools: [],
        errorCode: "PROBE_TIMEOUT",
        errorMessage: "探测超时",
        verificationUrl: "javascript:alert(1)",
      }),
    },
  });
  assert.match(unsafeUrlHtml, />配额异常</);
  assert.equal(unsafeUrlHtml.includes("javascript:alert"), false);
});

test("GlobalStatusBar popover orders matched active pool first, respects local vs remote host header, stale/offline footer, and never renders AI Credits", () => {
  const localHost = makeHost("local", "local-mac", { isLocal: true });
  const remoteHost = makeHost("nix-home", "nix-home", {
    isLocal: false,
    status: "offline",
  });

  // Local host: matched gemini-pro pool floats ahead of claude-sonnet; host name stays quiet; credits ignored
  const localSnap = makeQuotaSnapshot({
    credits: { balance: 999, currency: "USD", unit: "credits" },
  });
  const localHtml = renderStatusBar({
    hosts: [localHost, remoteHost],
    activeHost: localHost,
    activeSession: makeSession("acp-agy-1", {
      hostId: "local",
      model: "gemini-2.5-pro",
    }),
    quotaByNodeSource: { "local::acp:agy": localSnap },
    initialOpenSlot: "quota",
  });

  const geminiIdx = localHtml.indexOf('data-pool-id="gemini-pro"');
  const claudeIdx = localHtml.indexOf('data-pool-id="claude-sonnet"');
  assert.ok(geminiIdx > 0 && claudeIdx > 0);
  assert.ok(
    geminiIdx < claudeIdx,
    "matched active pool must float to top of popover",
  );
  assert.match(localHtml, /data-pool-id="gemini-pro" data-active-pool="true"/);
  assert.match(localHtml, /class="sb-quota-current-pill">当前</);
  // Popover header includes monochrome ProviderGlyph beside displayName
  assert.match(
    localHtml,
    /class="provider-glyph sb-quota-head-glyph" data-provider-glyph="agy"/,
  );
  // Local host stays quiet (no remote host suffix in popover header)
  assert.equal(localHtml.includes('data-testid="sb-quota-remote-host"'), false);
  // Zero AI Credits rendered
  assert.equal(localHtml.includes("999"), false);
  assert.equal(localHtml.toLowerCase().includes("credits"), false);
  assert.match(localHtml, /仅展示当前主机配额/);

  // Remote offline host: shows remote host name, stale indicator, amber warning footer, disabled refresh button
  const remoteHtml = renderStatusBar({
    hosts: [localHost, remoteHost],
    activeHost: remoteHost,
    activeSession: makeSession("acp-agy-2", {
      hostId: "nix-home",
      hostName: "nix-home",
      isRemote: true,
      model: "gemini-2.5-pro",
    }),
    quotaByNodeSource: { "nix-home::acp:agy": makeQuotaSnapshot() },
    initialOpenSlot: "quota",
  });
  assert.match(remoteHtml, /data-testid="sb-quota-remote-host"/);
  assert.match(remoteHtml, /nix-home/);
  assert.match(remoteHtml, /sb-quota-stale/);
  assert.match(remoteHtml, /sb-quota-footer-warn/);
  assert.match(remoteHtml, /主机离线/);
  assert.match(remoteHtml, /disabled="" data-testid="sb-quota-refresh-btn"/);
});

// ---------------------------------------------------------------------------
// 3. CommandRegistry `g q` conditional registration
// ---------------------------------------------------------------------------

test("createDesktopCommands registers `g q` only when active session has a quota slot", () => {
  const state = buildInitialLiveSnapshot();
  state.quotaByNodeSource["local::acp:agy"] = makeQuotaSnapshot();
  const activeSession = makeSession("acp-agy-1");

  const ref = {
    current: {
      snapshot: state,
      activeSession,
      kb: {} as never,
    } as never,
  };

  const withoutQuota = createDesktopCommands(ref, {
    hasActiveSession: true,
    hasActiveGitSession: false,
    isActiveWorktreeSession: false,
    hasActiveQuota: false,
    hasThemeToggle: true,
  });
  assert.equal(
    withoutQuota.some((c) => c.id === "chord.quota"),
    false,
  );

  const withQuota = createDesktopCommands(ref, {
    hasActiveSession: true,
    hasActiveGitSession: false,
    isActiveWorktreeSession: false,
    hasActiveQuota: true,
    hasThemeToggle: true,
  });
  const quotaCmd = withQuota.find((c) => c.id === "chord.quota");
  assert.ok(quotaCmd);
  assert.deepEqual(quotaCmd.defaultBindings, ["g q"]);
  assert.equal(
    quotaCmd.when?.({
      region: "stream",
      isTextInput: false,
      isComposing: false,
      hasOverlay: false,
      hasPendingApproval: false,
      approvalRisk: "none",
      hasPendingQuestion: false,
      isStreaming: false,
      chordPrefix: null,
    }),
    true,
  );
  assert.equal(
    quotaCmd.when?.({
      region: "stream",
      isTextInput: false,
      isComposing: false,
      hasOverlay: true,
      hasPendingApproval: false,
      approvalRisk: "none",
      hasPendingQuestion: false,
      isStreaming: false,
      chordPrefix: null,
    }),
    false,
  );
});

// ---------------------------------------------------------------------------
// 4. Popover keyboard contract (`r` refresh, IME guard, editable guard, `Esc` close)
//    + count-based meters
// ---------------------------------------------------------------------------

test("resolveQuotaPopoverKeyAction enforces IME safety, editable target guard, modifier/repeat checks, and refresh/close mapping", () => {
  // Plain `r` and `R` trigger refresh when allowed
  assert.equal(
    resolveQuotaPopoverKeyAction(
      { key: "r" },
      { isEditableTarget: false, canRefresh: true },
    ),
    "refresh",
  );
  assert.equal(
    resolveQuotaPopoverKeyAction(
      { key: "R" },
      { isEditableTarget: false, canRefresh: true },
    ),
    "refresh",
  );

  // Blocked when composing (IME), keyCode 229, typing in input, modifier pressed, key repeat, or cannot refresh
  assert.equal(
    resolveQuotaPopoverKeyAction(
      { key: "r", isComposing: true },
      { isEditableTarget: false, canRefresh: true },
    ),
    "noop",
  );
  assert.equal(
    resolveQuotaPopoverKeyAction(
      { key: "r", keyCode: 229 },
      { isEditableTarget: false, canRefresh: true },
    ),
    "noop",
  );
  assert.equal(
    resolveQuotaPopoverKeyAction(
      { key: "r" },
      { isEditableTarget: true, canRefresh: true },
    ),
    "noop",
  );
  assert.equal(
    resolveQuotaPopoverKeyAction(
      { key: "r", metaKey: true },
      { isEditableTarget: false, canRefresh: true },
    ),
    "noop",
  );
  assert.equal(
    resolveQuotaPopoverKeyAction(
      { key: "r", repeat: true },
      { isEditableTarget: false, canRefresh: true },
    ),
    "noop",
  );
  assert.equal(
    resolveQuotaPopoverKeyAction(
      { key: "r" },
      { isEditableTarget: false, canRefresh: false },
    ),
    "noop",
  );

  // `Escape` closes unless IME composing
  assert.equal(
    resolveQuotaPopoverKeyAction(
      { key: "Escape" },
      { isEditableTarget: false, canRefresh: true },
    ),
    "close",
  );
  assert.equal(
    resolveQuotaPopoverKeyAction(
      { key: "Escape", isComposing: true },
      { isEditableTarget: false, canRefresh: true },
    ),
    "noop",
  );

  // Count-based meters render compact count in bar (120 and 120/500)
  const countHtml = renderStatusBar({
    quotaByNodeSource: {
      "local::acp:agy": makeQuotaSnapshot({
        pools: [
          {
            poolId: "gemini-pro",
            label: "Gemini Pro",
            state: "available",
            models: ["gemini-2.5-pro"],
            meters: [
              {
                meterId: "daily",
                window: "P1D",
                remainingAmount: 120,
                status: "ok",
              },
            ],
          },
        ],
      }),
    },
  });
  assert.match(countHtml, />120</);
});

test("listExternalEngines does not clobber authoritative degraded/cooldown quota snapshots with equal-timestamp cached engine.quota", async () => {
  const state = buildInitialLiveSnapshot();
  state.quotaByNodeSource["local::acp:agy"] = makeQuotaSnapshot({
    status: "degraded",
    errorCode: "PROBE_TIMEOUT",
    errorMessage: "Timed out",
    fetchedAt: NOW_MS - 30_000,
    capturedAtMs: NOW_MS - 60_000,
    cooldownUntilMs: NOW_MS + 10_000,
  });

  const actions = createElectronProviderActions({
    api: {
      acp: {
        enginesList: async () => ({
          ok: true,
          data: {
            hasEnabled: true,
            engines: [
              {
                id: "agy",
                displayName: "Antigravity",
                builtin: true,
                enabled: true,
                command: "agy",
                args: ["acp"],
                status: "ready",
                quota: {
                  source: "cli_probe",
                  capturedAtMs: NOW_MS - 60_000,
                  pools: [
                    {
                      poolId: "gemini-pro",
                      label: "Gemini Pro",
                      state: "available",
                      meters: [
                        {
                          meterId: "5h",
                          usedPercent: 25,
                          remainingPercent: 75,
                          status: "ok",
                        },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        }),
      },
    } as never,
    state,
    emit: () => {},
    recordError: () => {},
  });

  const res = await actions.listExternalEngines("local", { probe: false });
  assert.equal(res.ok, true);
  assert.equal(state.quotaByNodeSource["local::acp:agy"]?.status, "degraded");
  assert.equal(
    state.quotaByNodeSource["local::acp:agy"]?.errorCode,
    "PROBE_TIMEOUT",
  );
  assert.equal(
    state.quotaByNodeSource["local::acp:agy"]?.cooldownUntilMs,
    NOW_MS + 10_000,
  );
});

// ---------------------------------------------------------------------------
// 5. ProviderGlyph Resolution & Monochrome SVGs + Calm Scaling Zoom Slot
// ---------------------------------------------------------------------------

test("ProviderGlyph resolves known engines/providers to monochrome currentColor SVGs and falls back to Gauge", () => {
  assert.equal(resolveProviderGlyphKind({ engineId: "agy" }), "agy");
  assert.equal(
    resolveProviderGlyphKind({ sourceKey: "acp:antigravity" }),
    "agy",
  );
  assert.equal(resolveProviderGlyphKind({ providerId: "anthropic" }), "claude");
  assert.equal(resolveProviderGlyphKind({ engineId: "claude-code" }), "claude");
  assert.equal(resolveProviderGlyphKind({ engineId: "codex" }), "codex");
  assert.equal(resolveProviderGlyphKind({ providerId: "openai" }), "codex");
  assert.equal(resolveProviderGlyphKind({ engineId: "gemini-cli" }), "gemini");
  assert.equal(resolveProviderGlyphKind({ providerId: "google" }), "gemini");
  assert.equal(
    resolveProviderGlyphKind({ engineId: "deepseek", providerId: "custom" }),
    "fallback",
  );
  assert.equal(resolveProviderGlyphKind({}), "fallback");

  for (const [props, expected] of [
    [{ engineId: "agy" }, "agy"],
    [{ providerId: "claude" }, "claude"],
    [{ sourceKey: "acp:codex" }, "codex"],
    [{ providerId: "google" }, "gemini"],
    [{ engineId: "custom-llm" }, "fallback"],
  ] as const) {
    const html = renderToStaticMarkup(React.createElement(ProviderGlyph, props));
    assert.match(html, new RegExp(`data-provider-glyph="${expected}"`));
    assert.match(html, /stroke="currentColor"/);
    assert.match(html, /fill="none"/);
    assert.match(html, /aria-hidden="true"/);
    assert.equal(/#[0-9a-f]{3,6}|rgb\(|oklch\(/i.test(html), false);
  }
});

test("GlobalStatusBar renders calm Scaling zoom slot only when zoom !== 100%", () => {
  const defaultZoomHtml = renderStatusBar({ zoomFactor: 1 });
  assert.equal(defaultZoomHtml.includes('data-testid="sb-zoom-slot"'), false);

  const zoomedHtml = renderStatusBar({ zoomFactor: 1.9 });
  assert.match(zoomedHtml, /data-testid="sb-zoom-slot"/);
  assert.match(zoomedHtml, /class="sb-slot mono sb-zoom sb-zoom-badge"/);
  assert.match(zoomedHtml, /title="界面缩放 190% · 点击重置为 100%"/);
  assert.match(zoomedHtml, /lucide-scaling/);
  assert.match(zoomedHtml, />190%</);
});
