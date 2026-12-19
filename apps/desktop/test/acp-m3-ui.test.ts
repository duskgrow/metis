import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { HostSessionEventsResponse } from "@metis/protocol/runtime";
import type {
  DesktopSnapshot,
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

const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { createAcpSessionPoller } = await import(
  "../renderer/bridge/electron-acp.ts"
);
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const { SessionTelemetryStrip, formatCostUsd } = await import(
  "../renderer/components/SessionTelemetryStrip.tsx"
);
const {
  CompactionDivider,
  CompactionInProgressLine,
  StreamNoticeCard,
  formatCompactionHeadline,
  isQuotaRelatedNotice,
} = await import("../renderer/components/StreamStatusItems.tsx");

function makeHost(id = "local", name = "本机"): HostNode {
  return {
    id,
    name,
    isLocal: true,
    status: "online",
    lifecycle: "active",
    endpoint: "127.0.0.1:4190",
    projects: ["metis"],
    pendingCount: 0,
    runningCount: 0,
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
    hostName: "本机",
    isRemote: false,
    project: "metis",
    cwd: "/repo/metis",
    branch: "main",
    status: "idle",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    permissionPreset: "default",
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

function wrapProviders(
  node: React.ReactElement,
  snapshot: DesktopSnapshot,
): React.ReactElement {
  const stubBridge = {
    getSnapshot: async () => snapshot,
    subscribe: () => () => {},
  } as unknown as RendererBridge;
  return React.createElement(
    MetisBridgeContext.Provider,
    {
      value: {
        bridge: stubBridge,
        snapshot,
        theme: "dark",
        setTheme: () => {},
      },
    },
    React.createElement(KeyboardProvider, { isMac: false }, node),
  );
}

test("SessionTelemetryStrip renders conditional thoughtTokens and adaptive costUsd inside tok popover with zero extra resting slots", () => {
  assert.equal(formatCostUsd(0.0042), "$0.0042");
  assert.equal(formatCostUsd(0.0099), "$0.0099");
  assert.equal(formatCostUsd(0.01), "$0.01");
  assert.equal(formatCostUsd(0.18), "$0.18");
  assert.equal(formatCostUsd(1.5), "$1.50");

  const snap = buildInitialLiveSnapshot();

  // 1. Sub-cent cost + thoughtTokens present -> still max 3 resting slots, both rows visible in tok popover + cost in tooltip
  const richSess = makeSession("s-rich", {
    model: "claude-sonnet-4",
    telemetry: {
      hostName: "本机",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 52,
      ttftMs: 450,
      uncachedInputTokens: 12_000,
      cacheReadTokens: 48_000,
      cacheWriteTokens: 0,
      cacheHitPct: 80,
      outputTokens: 3_200,
      thoughtTokens: 1_800,
      costUsd: 0.0042,
      costCurrency: "USD",
      contextUsedTokens: 60_000,
      contextWindow: 200_000,
      contextPct: 30,
      contextTokens: "60.0k / 200.0k",
    },
  });
  const richHtml = renderToStaticMarkup(
    wrapProviders(
      React.createElement(SessionTelemetryStrip, {
        session: richSess,
        activeModelsCount: 1,
        initialOpenSlot: "tok",
      }),
      snap,
    ),
  );
  // Zero new resting slots: exactly 3 `.sts-slot` buttons (tok, cache, context)
  const slotMatches = richHtml.match(/class="sts-slot mono/g);
  assert.equal(slotMatches?.length, 3);
  assert.match(richHtml, /data-testid="sts-slot-tok"[^>]*title="[^"]*会话费用 \$0\.0042"/);
  assert.match(richHtml, /data-testid="sts-thought-tokens-row"/);
  assert.match(richHtml, /思考 Token<\/span><span[^>]*>1\.8k<\/span>/);
  assert.match(richHtml, /data-testid="sts-cost-usd-row"/);
  assert.match(richHtml, /会话费用<\/span><span[^>]*>\$0\.0042<\/span>/);
  // Verify 思考 Token appears immediately after 累计输出 inside the tok popover
  const popoverHtml = richHtml.slice(
    richHtml.indexOf('data-testid="sts-popover-tok"'),
  );
  const outIdx = popoverHtml.indexOf("累计输出");
  const thoughtIdx = popoverHtml.indexOf("思考 Token");
  const costIdx = popoverHtml.indexOf("会话费用");
  assert.ok(outIdx > 0 && thoughtIdx > outIdx && costIdx > thoughtIdx);

  // 2. >= $0.01 cost formats with 2 decimals ($0.18); undefined thoughtTokens hides row
  const midCostSess = makeSession("s-mid-cost", {
    telemetry: {
      ...richSess.telemetry,
      thoughtTokens: 0,
      costUsd: 0.18,
    },
  });
  const midHtml = renderToStaticMarkup(
    wrapProviders(
      React.createElement(SessionTelemetryStrip, {
        session: midCostSess,
        activeModelsCount: 1,
        initialOpenSlot: "tok",
      }),
      snap,
    ),
  );
  assert.doesNotMatch(midHtml, /data-testid="sts-thought-tokens-row"/);
  assert.match(midHtml, /会话费用<\/span><span[^>]*>\$0\.18<\/span>/);

  // 3. Undefined costUsd never invents $0.00 and omits row + tooltip cost
  const noCostSess = makeSession("s-no-cost", {
    telemetry: {
      hostName: "本机",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 40,
      outputTokens: 500,
      cacheHitPct: 0,
      contextPct: 10,
      contextTokens: "20k",
    },
  });
  const noCostHtml = renderToStaticMarkup(
    wrapProviders(
      React.createElement(SessionTelemetryStrip, {
        session: noCostSess,
        activeModelsCount: 1,
        initialOpenSlot: "tok",
      }),
      snap,
    ),
  );
  assert.doesNotMatch(noCostHtml, /data-testid="sts-cost-usd-row"/);
  assert.doesNotMatch(noCostHtml, /会话费用/);
  assert.doesNotMatch(noCostHtml, /\$0\.00/);
});

test("CompactionDivider and CompactionInProgressLine render token deltas, fallback headline, collapsible summary, and in-progress line", () => {
  assert.equal(
    formatCompactionHeadline({
      compactionId: "c1",
      beforeTokens: 142_000,
      afterTokens: 38_000,
    }),
    "上下文已压缩 · 142k → 38k tok (-73%)",
  );
  assert.equal(formatCompactionHeadline({}), "上下文已压缩");

  // 1. With token delta and summary (collapsed vs expanded)
  const collapsedHtml = renderToStaticMarkup(
    React.createElement(CompactionDivider, {
      record: {
        compactionId: "c1",
        beforeTokens: 142_000,
        afterTokens: 38_000,
        summary: "已归档前 12 轮排查过程，保留当前接口改动。",
      },
    }),
  );
  assert.match(collapsedHtml, /data-testid="compaction-divider"/);
  assert.match(collapsedHtml, /✦/);
  assert.match(collapsedHtml, /上下文已压缩 · 142k → 38k tok \(-73%\)/);
  assert.match(collapsedHtml, /data-testid="compaction-summary-toggle"/);
  assert.match(collapsedHtml, /查看摘要/);
  assert.doesNotMatch(collapsedHtml, /data-testid="compaction-summary-body"/);

  const expandedHtml = renderToStaticMarkup(
    React.createElement(CompactionDivider, {
      record: {
        compactionId: "c1",
        beforeTokens: 142_000,
        afterTokens: 38_000,
        summary: "已归档前 12 轮排查过程，保留当前接口改动。",
      },
      defaultSummaryOpen: true,
    }),
  );
  assert.match(expandedHtml, /收起摘要/);
  assert.match(expandedHtml, /data-testid="compaction-summary-body"/);
  assert.match(expandedHtml, /已归档前 12 轮排查过程，保留当前接口改动。/);

  // 2. Without token delta and without summary -> fallback label & no toggle button
  const minimalHtml = renderToStaticMarkup(
    React.createElement(CompactionDivider, { record: {} }),
  );
  assert.match(minimalHtml, /✦/);
  assert.match(minimalHtml, /上下文已压缩/);
  assert.doesNotMatch(minimalHtml, /data-testid="compaction-summary-toggle"/);

  // 3. In-progress indicator
  const inProgressHtml = renderToStaticMarkup(
    React.createElement(CompactionInProgressLine, {
      active: { compactionId: "c2", beforeTokens: 142_000 },
    }),
  );
  assert.match(inProgressHtml, /data-testid="compaction-in-progress"/);
  assert.match(inProgressHtml, /正在压缩上下文…/);
  assert.match(inProgressHtml, /142k tok/);
});

test("StreamNoticeCard renders 3 tiers (info/warning/error), contextual quota/retry actions, and blocks unsafe actionUrl", () => {
  // 1. Info tier
  const infoHtml = renderToStaticMarkup(
    React.createElement(StreamNoticeCard, {
      note: {
        label: "info",
        detail: "引擎已自动启用增量缓存",
        severity: "info",
      },
      timestamp: "10:15",
    }),
  );
  assert.match(infoHtml, /data-severity="info"/);
  assert.match(infoHtml, /severity-info/);
  assert.match(infoHtml, /role="status"/);
  assert.match(infoHtml, /引擎已自动启用增量缓存/);

  // 2. Warning tier with quota contextual button + safe https actionUrl
  const quotaNote = {
    label: "配额提醒",
    title: "接近请求配额上限",
    detail: "当前 5h 窗口已使用 92%",
    severity: "warning" as const,
    code: "QUOTA_WARNING",
    actionUrl: "https://console.example.com/quota",
  };
  assert.equal(isQuotaRelatedNotice(quotaNote), true);

  const warnWithQuotaHtml = renderToStaticMarkup(
    React.createElement(StreamNoticeCard, {
      note: quotaNote,
      hasQuotaSlot: true,
      onOpenExternalUrl: () => {},
    }),
  );
  assert.match(warnWithQuotaHtml, /data-severity="warning"/);
  assert.match(warnWithQuotaHtml, /severity-warning/);
  assert.match(warnWithQuotaHtml, /data-testid="notice-quota-btn"/);
  assert.match(warnWithQuotaHtml, /查看配额/);
  assert.match(warnWithQuotaHtml, /data-testid="notice-action-url-btn"/);

  // Without quota slot -> omit quota trigger button
  const warnWithoutQuotaHtml = renderToStaticMarkup(
    React.createElement(StreamNoticeCard, {
      note: quotaNote,
      hasQuotaSlot: false,
      onOpenExternalUrl: () => {},
    }),
  );
  assert.doesNotMatch(warnWithoutQuotaHtml, /data-testid="notice-quota-btn"/);

  // 3. Compaction failed warning with /compact retry button
  const compactFailHtml = renderToStaticMarkup(
    React.createElement(StreamNoticeCard, {
      note: {
        label: "上下文压缩失败",
        title: "上下文压缩失败",
        detail: "摘要生成超时",
        severity: "warning",
        code: "COMPACTION_FAILED",
        retryCommand: "/compact",
      },
      canRetryCommand: true,
      onRetryCommand: () => {},
    }),
  );
  assert.match(compactFailHtml, /data-testid="notice-retry-btn"/);
  assert.match(compactFailHtml, /重试 \(\/compact\)/);

  // 4. Error tier blocks unsafe actionUrl (javascript: / remote http://)
  const errUnsafeHtml = renderToStaticMarkup(
    React.createElement(StreamNoticeCard, {
      note: {
        label: "认证失效",
        title: "登录凭证已过期",
        detail: "请重新认证",
        severity: "error",
        actionUrl: "javascript:alert(1)",
      },
      onOpenExternalUrl: () => {},
    }),
  );
  assert.match(errUnsafeHtml, /data-severity="error"/);
  assert.match(errUnsafeHtml, /role="alert"/);
  assert.doesNotMatch(errUnsafeHtml, /data-testid="notice-action-url-btn"/);

  // 5. Safe actionUrl without onOpenExternalUrl handler omits button instead of rendering a dead button
  const noHandlerHtml = renderToStaticMarkup(
    React.createElement(StreamNoticeCard, {
      note: {
        label: "提示",
        detail: "查看文档",
        severity: "info",
        actionUrl: "https://docs.example.com/guide",
      },
    }),
  );
  assert.doesNotMatch(noHandlerHtml, /data-testid="notice-action-url-btn"/);
});

test("createAcpSessionPoller prefers unified runtime:sessionEvents for standard ACP sessions, falls back on 404, and keeps agy on legacy subagent stream", async () => {
  // 1. Standard ACP session (claude) uses runtime:sessionEvents and applies compaction/notice/usage/turnTelemetry/quota
  {
    const state = buildInitialLiveSnapshot();
    state.hosts = [makeHost("local", "本机")];
    state.sessions = [
      makeSession("acp-claude-1", {
        provider: "acp:claude",
        status: "running",
      }),
    ];
    let runtimeCalls = 0;
    let legacyCalls = 0;
    const poller = createAcpSessionPoller({
      state,
      emit: () => {},
      api: {
        runtime: {
          engines: async () => ({ ok: true, data: { engines: [] } }),
          sessionEvents: async () => {
            runtimeCalls += 1;
            const payload: HostSessionEventsResponse = {
              sessionId: "acp-claude-1",
              protocol: "acp",
              lastSeq: 3,
              hasMore: false,
              state: "idle",
              turnTelemetry: {
                tokPerSec: 48,
                ttftMs: 310,
                outputTokens: 900,
              },
              quota: {
                sourceKey: "acp:claude",
                engineId: "claude",
                displayName: "Claude",
                source: "acp_protocol",
                status: "ok",
                fetchedAt: 1_700_000_100_000,
                pools: [],
              },
              events: [
                {
                  seq: 1,
                  sessionId: "acp-claude-1",
                  protocol: "acp",
                  timestampMs: 1_700_000_100_000,
                  kind: "usage",
                  thoughtTokens: 600,
                  costUsd: 0.015,
                  costCurrency: "USD",
                },
                {
                  seq: 2,
                  sessionId: "acp-claude-1",
                  protocol: "acp",
                  timestampMs: 1_700_000_101_000,
                  kind: "compaction_update",
                  compactionId: "cmp-u-1",
                  status: "completed",
                  beforeTokens: 100_000,
                  afterTokens: 25_000,
                  summary: "Unified compaction summary",
                },
                {
                  seq: 3,
                  sessionId: "acp-claude-1",
                  protocol: "acp",
                  timestampMs: 1_700_000_102_000,
                  kind: "system_notice",
                  label: "提示",
                  detail: "已切换至高速通道",
                  severity: "info",
                },
              ],
            };
            return { ok: true, data: payload };
          },
        },
        acp: {
          enginesList: async () => ({ ok: true }),
          engineConnect: async () => ({ ok: true }),
          engineDisconnect: async () => ({ ok: true }),
          engineCustom: async () => ({ ok: true }),
          quota: async () => ({ ok: true }),
          sessionsList: async () => ({ ok: true }),
          sessionCreate: async () => ({ ok: true }),
          sessionEvents: async () => {
            legacyCalls += 1;
            return { ok: true, data: { events: [] } };
          },
          sessionPrompt: async () => ({ ok: true }),
          sessionConfig: async () => ({ ok: true }),
          sessionCancel: async () => ({ ok: true }),
          sessionPermission: async () => ({ ok: true }),
          sessionClose: async () => ({ ok: true }),
        },
      },
    });

    await poller.pollOnce("local", "acp-claude-1");
    assert.equal(runtimeCalls, 1);
    assert.equal(legacyCalls, 0);
    const sess = state.sessions[0]!;
    assert.equal(sess.status, "idle");
    assert.equal(sess.telemetry.tokPerSec, 48);
    assert.equal(sess.telemetry.thoughtTokens, 600);
    assert.equal(sess.telemetry.costUsd, 0.015);
    assert.equal(state.quotaByNodeSource["local::acp:claude"]?.status, "ok");
    assert.equal(
      state.messagesBySession["acp-claude-1"]?.some(
        (m) => m.compaction?.compactionId === "cmp-u-1",
      ),
      true,
    );
    assert.equal(
      state.messagesBySession["acp-claude-1"]?.some(
        (m) => m.systemContext?.severity === "info",
      ),
      true,
    );
    poller.dispose();
  }

  // 2. Older remote node returning 404 on runtime:sessionEvents falls back immediately to legacy acp:sessionEvents and remembers the node
  {
    const state = buildInitialLiveSnapshot();
    state.hosts = [makeHost("old-remote", "旧节点")];
    state.sessions = [
      makeSession("acp-codex-1", {
        hostId: "old-remote",
        provider: "acp:codex",
        status: "running",
      }),
    ];
    let runtimeCalls = 0;
    let legacyCalls = 0;
    const poller = createAcpSessionPoller({
      state,
      emit: () => {},
      api: {
        runtime: {
          engines: async () => ({ ok: true, data: { engines: [] } }),
          sessionEvents: async () => {
            runtimeCalls += 1;
            return { ok: false, code: "NOT_FOUND", error: "HTTP 404 Not Found" };
          },
        },
        acp: {
          enginesList: async () => ({ ok: true }),
          engineConnect: async () => ({ ok: true }),
          engineDisconnect: async () => ({ ok: true }),
          engineCustom: async () => ({ ok: true }),
          quota: async () => ({ ok: true }),
          sessionsList: async () => ({ ok: true }),
          sessionCreate: async () => ({ ok: true }),
          sessionEvents: async () => {
            legacyCalls += 1;
            return {
              ok: true,
              data: {
                events:
                  legacyCalls === 1
                    ? [
                        {
                          seq: 1,
                          timestamp: 1_700_000_200_000,
                          event: {
                            kind: "notice",
                            severity: "warning",
                            title: "Legacy notice",
                            message: "Fallback worked",
                          },
                        },
                      ]
                    : [],
                session: { state: "idle", lastSeq: 1 },
              },
            };
          },
          sessionPrompt: async () => ({ ok: true }),
          sessionConfig: async () => ({ ok: true }),
          sessionCancel: async () => ({ ok: true }),
          sessionPermission: async () => ({ ok: true }),
          sessionClose: async () => ({ ok: true }),
        },
      },
    });

    await poller.pollOnce("old-remote", "acp-codex-1");
    await poller.pollOnce("old-remote", "acp-codex-1");
    assert.equal(runtimeCalls, 1); // Only probed once; cached fallback for node
    assert.equal(legacyCalls, 2);
    assert.equal(
      state.messagesBySession["acp-codex-1"]?.[0]?.systemContext?.title,
      "Legacy notice",
    );
    poller.dispose();
  }

  // 3. agy session stays on legacy acp:sessionEvents (preserving subagent sidecar metadata + new compaction/usage/notice)
  {
    const state = buildInitialLiveSnapshot();
    state.hosts = [makeHost("local", "本机")];
    state.sessions = [
      makeSession("acp-agy-1", {
        provider: "acp:agy",
        status: "running",
      }),
    ];
    let runtimeCalls = 0;
    let legacyCalls = 0;
    const poller = createAcpSessionPoller({
      state,
      emit: () => {},
      api: {
        runtime: {
          engines: async () => ({ ok: true, data: { engines: [] } }),
          sessionEvents: async () => {
            runtimeCalls += 1;
            return {
              ok: true,
              data: {
                sessionId: "acp-agy-1",
                protocol: "acp",
                events: [],
                lastSeq: 0,
                hasMore: false,
              },
            };
          },
        },
        acp: {
          enginesList: async () => ({ ok: true }),
          engineConnect: async () => ({ ok: true }),
          engineDisconnect: async () => ({ ok: true }),
          engineCustom: async () => ({ ok: true }),
          quota: async () => ({ ok: true }),
          sessionsList: async () => ({ ok: true }),
          sessionCreate: async () => ({ ok: true }),
          sessionEvents: async () => {
            legacyCalls += 1;
            return {
              ok: true,
              data: {
                events: [
                  {
                    seq: 1,
                    timestamp: 1_700_000_300_000,
                    event: {
                      kind: "subagent",
                      childSessionId: "child-42",
                      title: "Research Worker",
                      state: "running",
                    },
                  },
                  {
                    seq: 2,
                    timestamp: 1_700_000_301_000,
                    event: {
                      kind: "compaction_update",
                      compactionId: "agy-cmp-1",
                      status: "completed",
                      beforeTokens: 120_000,
                      afterTokens: 30_000,
                    },
                  },
                ],
                session: {
                  state: "running",
                  lastSeq: 2,
                  subagentChildren: [
                    {
                      id: "acp-agy-sub-child-42",
                      mode: "one-shot",
                      label: "Research Worker",
                    },
                  ],
                },
              },
            };
          },
          sessionPrompt: async () => ({ ok: true }),
          sessionConfig: async () => ({ ok: true }),
          sessionCancel: async () => ({ ok: true }),
          sessionPermission: async () => ({ ok: true }),
          sessionClose: async () => ({ ok: true }),
        },
      },
    });

    await poller.pollOnce("local", "acp-agy-1");
    assert.equal(runtimeCalls, 0);
    assert.equal(legacyCalls, 1);
    assert.equal(
      state.sessions.some((s) => s.id === "acp-agy-sub-child-42"),
      true,
    );
    assert.equal(
      state.messagesBySession["acp-agy-1"]?.some(
        (m) => m.compaction?.compactionId === "agy-cmp-1",
      ),
      true,
    );
    poller.dispose();
  }
});
