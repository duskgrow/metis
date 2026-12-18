import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type {
  DesktopSnapshot,
  HostNode,
  SessionItem,
  SessionTelemetry,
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

const { normalizeSessions, normalizeWorkspaces } = await import(
  "../renderer/bridge/dsh-normalizers.ts"
);
const {
  accumulateUsageToTelemetry,
  applyProjectionsToTelemetry,
  applyUsageToTelemetry,
  mergeFallbackTelemetry,
} = await import("../renderer/bridge/dsh-telemetry.ts");
const { mergeNodeSessions } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { normalizeChatHistory } = await import(
  "../renderer/bridge/dsh-event-normalizers.ts"
);
const { applyElectronStreamBatch, applySessionEvent } = await import(
  "../renderer/bridge/electron-stream.ts"
);
const { createAcpSessionPoller, normalizeAcpSessionSummary } = await import(
  "../renderer/bridge/electron-acp.ts"
);
const { SessionTelemetryStrip } = await import(
  "../renderer/components/SessionTelemetryStrip.tsx"
);
const { ConversationPane } = await import(
  "../renderer/components/ConversationPane.tsx"
);
const { FloatingComposer } = await import(
  "../renderer/components/FloatingComposer.tsx"
);
const { MetisBridgeProvider } = await import("../renderer/bridge/context.tsx");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");

const host: HostNode = {
  id: "local",
  name: "本机",
  isLocal: true,
  status: "online",
  endpoint: "127.0.0.1:4790",
  projects: ["metis"],
  pendingCount: 0,
  runningCount: 0,
};

function makeEmptyTelemetry(): SessionTelemetry {
  return {
    hostName: "本机",
    branch: "main",
    mcpConnected: 0,
    backgroundJobs: 0,
    tokPerSec: 0,
    cacheHitPct: 0,
    contextPct: 0,
    contextTokens: "",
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
    cwd: "/work/metis",
    branch: "main",
    status: "idle",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    telemetry: makeEmptyTelemetry(),
    ...overrides,
  };
}

function makeSnapshot(
  overrides: Partial<DesktopSnapshot> = {},
): DesktopSnapshot {
  return {
    fixture: "normal",
    isLiveMode: false,
    zoomFactor: 1,
    themePreference: "dark",
    defaultDensity: "standard",
    hiddenHostIds: [],
    effortByModel: {},
    modelCatalogByNode: {},
    providersByNode: {},
    mcpServersByNode: {},
    hosts: [host],
    sessions: [],
    draftSession: null,
    activeSessionId: null,
    activeWorkspace: null,
    messagesBySession: {},
    pendingApprovalsBySession: {},
    pendingQuestionsBySession: {},
    queuedMessagesBySession: {},
    workItems: [],
    identityFingerprint: "test",
    hubUrl: "",
    hubConnected: false,
    directNodes: [],
    settingsByNode: {},
    terminals: [],
    gitStatusByCwd: {},
    worktreesByRepo: {},
    ...overrides,
  };
}

function withMockWindow<T>(fn: () => T): T {
  const g = globalThis as { window?: unknown };
  const hadWindow = Object.prototype.hasOwnProperty.call(g, "window");
  const prevWindow = g.window;
  g.window = {
    location: { search: "" },
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  };
  try {
    return fn();
  } finally {
    if (hadWindow) g.window = prevWindow;
    else delete g.window;
  }
}

test("DSH normalizeSessions extracts modelSelection and summary projection telemetry for read-only subagents", () => {
  const ws = normalizeWorkspaces({
    items: [{ id: "ws-1", title: "metis", path: "/work/metis" }],
  });
  const sessions = normalizeSessions(
    {
      sessions: [
        {
          sessionId: "sub-ro-1",
          origin: "subagent",
          parentSessionId: "parent-1",
          subagentMode: "one-shot",
          cwd: "/work/metis",
          running: false,
          projections: {
            values: {
              subagent: { mode: "one-shot", label: "Code Reviewer" },
              modelSelection: {
                lastUsed: {
                  provider: "openai",
                  model: "gpt-5.4",
                  reasoningEffort: "high",
                },
                next: null,
              },
              tokenUsage: {
                uncachedInputTokens: 4_000,
                cacheReadTokens: 36_000,
                cacheWriteTokens: 1_000,
                outputTokens: 2_200,
              },
              contextPressure: {
                contextWindow: 200_000,
                projectedTokens: 50_000,
              },
              contextBreakdown: {
                systemTokens: 8_000,
                toolsTokens: 12_000,
                messageTokens: 30_000,
              },
              sessionStats: {
                decodeTokens: 1_000,
                decodeMs: 20_000,
                ttftMs: 1_200,
                ttftSteps: 2,
                llmMs: 21_000,
                toolMs: 3_500,
              },
            },
          },
        },
      ],
    },
    host,
    ws,
  );

  assert.equal(sessions.length, 1);
  const sub = sessions[0]!;
  assert.equal(sub.provider, "openai");
  assert.equal(sub.model, "gpt-5.4");
  assert.equal(sub.effort, "high");
  assert.equal(sub.telemetry.uncachedInputTokens, 4_000);
  assert.equal(sub.telemetry.cacheReadTokens, 36_000);
  assert.equal(sub.telemetry.cacheWriteTokens, 1_000);
  assert.equal(sub.telemetry.outputTokens, 2_200);
  assert.equal(sub.telemetry.cacheHitPct, 88);
  assert.equal(sub.telemetry.contextUsedTokens, 50_000);
  assert.equal(sub.telemetry.contextWindow, 200_000);
  assert.equal(sub.telemetry.contextPct, 25);
  assert.equal(sub.telemetry.tokPerSec, 50);
  assert.equal(sub.telemetry.ttftMs, 600);
  assert.equal(sub.telemetry.llmMs, 21_000);
  assert.equal(sub.telemetry.toolMs, 3_500);
  assert.equal(sub.telemetry.systemTokens, 8_000);
});

test("DSH stream updates modelSelection from session.snapshot, session.projections (ch.val), and model/selection events", () => {
  const sub = makeSession("sub-live-1", {
    origin: "subagent",
    subagentMode: "one-shot",
    parentSessionId: "parent-1",
  });
  const state = makeSnapshot({ sessions: [sub] });
  const hooks = {
    onCoordinator: () => {},
    onHydrateNode: () => {},
    onRefreshModelsAndSettings: () => {},
  };

  // 1. session.snapshot with projections.values.modelSelection
  applyElectronStreamBatch(
    {
      seq: 1,
      events: [
        {
          type: "session.snapshot",
          nodeId: "local",
          sessionId: "sub-live-1",
          payload: {
            running: true,
            records: [],
            projections: {
              values: {
                modelSelection: {
                  lastUsed: {
                    provider: "anthropic",
                    model: "claude-sonnet-4-6",
                    reasoningEffort: "medium",
                  },
                  next: null,
                },
                tokenUsage: {
                  uncachedInputTokens: 3_000,
                  cacheReadTokens: 27_000,
                  outputTokens: 900,
                },
              },
            },
          },
        },
      ],
    },
    state,
    hooks,
  );
  assert.equal(sub.provider, "anthropic");
  assert.equal(sub.model, "claude-sonnet-4-6");
  assert.equal(sub.effort, "medium");
  assert.equal(sub.telemetry.outputTokens, 900);

  // 2. session.projections with `ch.val` (DSH wire key) for both subagent & modelSelection
  const changed = applyElectronStreamBatch(
    {
      seq: 2,
      events: [
        {
          type: "session.projections",
          nodeId: "local",
          sessionId: "sub-live-1",
          payload: {
            changes: [
              {
                key: "subagent",
                val: { mode: "one-shot", label: "Deep Auditor" },
              },
              {
                key: "modelSelection",
                val: {
                  lastUsed: {
                    provider: "deepseek",
                    model: "deepseek-reasoner",
                    reasoningEffort: "high",
                  },
                  next: null,
                },
              },
            ],
          },
        },
      ],
    },
    state,
    hooks,
  );
  assert.equal(changed, true);
  assert.equal(sub.subagentLabel, "Deep Auditor");
  assert.equal(sub.provider, "deepseek");
  assert.equal(sub.model, "deepseek-reasoner");
  assert.equal(sub.effort, "high");

  // 3. applySessionEvent handles request/header and model/selection
  const evChanged = applySessionEvent(
    state,
    "sub-live-1",
    {
      type: "request/header",
      data: {
        provider: "openai",
        model: "gpt-5.4-mini",
        reasoningEffort: "low",
        contextWindow: 128_000,
      },
    },
    3,
  );
  assert.equal(evChanged, true);
  assert.equal(sub.provider, "openai");
  assert.equal(sub.model, "gpt-5.4-mini");
  assert.equal(sub.effort, "low");
  assert.equal(sub.telemetry.contextWindow, 128_000);
});

test("chat.history usage does not clobber cumulative projection telemetry populated by session.follow", () => {
  const telemetry = makeEmptyTelemetry();
  applyProjectionsToTelemetry(telemetry, {
    tokenUsage: {
      uncachedInputTokens: 15_000,
      cacheReadTokens: 135_000,
      cacheWriteTokens: 5_000,
      outputTokens: 6_400,
    },
    contextPressure: {
      contextWindow: 200_000,
      projectedTokens: 64_000,
    },
    contextBreakdown: {
      systemTokens: 10_000,
      toolsTokens: 14_000,
      messageTokens: 40_000,
    },
  });

  // Simulate late chat.history arriving with single-message usage
  const histTelemetry = makeEmptyTelemetry();
  normalizeChatHistory(
    {
      records: [
        {
          type: "assistant/message",
          seq: 10,
          data: {
            message: { role: "assistant", content: "Final summary." },
            usage: {
              inputTokens: 500,
              cacheReadTokens: 2_000,
              outputTokens: 120,
            },
          },
        },
      ],
    },
    histTelemetry,
  );
  mergeFallbackTelemetry(telemetry, histTelemetry);
  // Direct applyUsageToTelemetry call during stream should also respect projection flags
  applyUsageToTelemetry(telemetry, {
    inputTokens: 300,
    cacheReadTokens: 1_000,
    outputTokens: 80,
  });

  // Cumulative projection counters and context breakdown remain intact!
  assert.equal(telemetry.uncachedInputTokens, 15_000);
  assert.equal(telemetry.cacheReadTokens, 135_000);
  assert.equal(telemetry.cacheWriteTokens, 5_000);
  assert.equal(telemetry.outputTokens, 6_400);
  assert.equal(telemetry.contextUsedTokens, 64_000);
  assert.equal(telemetry.contextWindow, 200_000);
  assert.equal(telemetry.contextPct, 32);
  assert.equal(telemetry.systemTokens, 10_000);

  // When projections did NOT populate telemetry, mergeFallbackTelemetry fills missing fields cleanly.
  const emptyTarget = makeEmptyTelemetry();
  mergeFallbackTelemetry(emptyTarget, histTelemetry);
  assert.equal(emptyTarget.uncachedInputTokens, 500);
  assert.equal(emptyTarget.cacheReadTokens, 2_000);
  assert.equal(emptyTarget.outputTokens, 120);
  assert.equal(emptyTarget.cacheHitPct, 80);
  assert.equal(emptyTarget.contextUsedTokens, 2_500);
});

test("ACP normalizeAcpSessionSummary and poller hydrate subagent model, effort, and full turn telemetry", async () => {
  const summary = normalizeAcpSessionSummary(
    {
      sessionId: "acp-agy-sub-child-1",
      driverId: "agy",
      driverName: "AGY",
      cwd: "/work/metis",
      title: "Codebase Researcher",
      state: "idle",
      origin: "subagent",
      parentSessionId: "acp-agy-parent-1",
      subagentMode: "one-shot",
      model: "gemini-4-pro",
      thoughtLevel: "high",
      usage: {
        contextUsedTokens: 18_500,
        inputTokens: 2_500,
        cachedReadTokens: 16_000,
        cachedWriteTokens: 500,
        outputTokens: 900,
      },
      lastTelemetry: {
        estimatedTokPerSec: 90,
        ttftMs: 420,
        llmMs: 10_000,
        toolDurationMs: 1_500,
      },
    },
    host,
  );
  assert.ok(summary);
  assert.equal(summary.model, "gemini-4-pro");
  assert.equal(summary.effort, "high");
  assert.equal(summary.telemetry.contextUsedTokens, 18_500);
  assert.equal(summary.telemetry.contextWindow, undefined);
  assert.equal(summary.telemetry.contextTokens, "18.5k");
  assert.equal(summary.telemetry.uncachedInputTokens, 2_500);
  assert.equal(summary.telemetry.cacheReadTokens, 16_000);
  assert.equal(summary.telemetry.cacheWriteTokens, 500);
  assert.equal(summary.telemetry.outputTokens, 900);
  assert.equal(summary.telemetry.cacheHitPct, 84);
  assert.equal(summary.telemetry.tokPerSec, 90);
  assert.equal(summary.telemetry.ttftMs, 420);
  assert.equal(summary.telemetry.llmMs, 10_000);
  assert.equal(summary.telemetry.toolMs, 1_500);

  // Poller live update via config_options + usage + session summary
  const child = makeSession("acp-claude-sub-1", {
    origin: "subagent",
    parentSessionId: "acp-claude-parent-1",
    subagentMode: "one-shot",
    provider: "acp:claude",
  });
  const state = makeSnapshot({ sessions: [child] });
  const poller = createAcpSessionPoller({
    api: {
      acp: {
        sessionEvents: async () => ({
          ok: true,
          data: {
            events: [
              {
                seq: 1,
                timestamp: 1000,
                event: {
                  kind: "config_options",
                  sessionId: "acp-claude-sub-1",
                  options: [
                    { id: "model", name: "Model", type: "select", currentValue: "claude-opus-4-6", options: [] },
                    { id: "reasoning_effort", name: "Effort", type: "select", currentValue: "high", options: [] },
                  ],
                },
              },
              {
                seq: 2,
                timestamp: 2000,
                event: {
                  kind: "usage",
                  sessionId: "acp-claude-sub-1",
                  usage: {
                    contextUsedTokens: 40_000,
                    contextWindowTokens: 200_000,
                    inputTokens: 4_000,
                    cachedReadTokens: 36_000,
                    outputTokens: 1_200,
                  },
                },
              },
            ],
            session: {
              sessionId: "acp-claude-sub-1",
              state: "idle",
              lastSeq: 2,
              lastTelemetry: {
                estimatedTokPerSec: 65,
                ttftMs: 500,
                llmMs: 8_000,
                toolDurationMs: 1_200,
              },
            },
          },
        }),
      },
    } as never,
    state,
    emit: () => {},
  });

  await poller.pollOnce("local", "acp-claude-sub-1");
  assert.equal(child.model, "claude-opus-4-6");
  assert.equal(child.effort, "high");
  assert.equal(child.telemetry.contextUsedTokens, 40_000);
  assert.equal(child.telemetry.contextWindow, 200_000);
  assert.equal(child.telemetry.contextPct, 20);
  assert.equal(child.telemetry.cacheHitPct, 90);
  assert.equal(child.telemetry.outputTokens, 1_200);
  assert.equal(child.telemetry.tokPerSec, 65);
  assert.equal(child.telemetry.llmMs, 8_000);
  poller.dispose();
});

test("SessionTelemetryStrip renders model/effort badge, token consumption without TPS, cache, and unknown-window context cleanly", () => {
  const roSession = makeSession("sub-ui-1", {
    origin: "subagent",
    subagentMode: "one-shot",
    provider: "acp:agy",
    model: "gemini-4-flash",
    effort: "medium",
    telemetry: {
      hostName: "本机",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 86,
      uncachedInputTokens: 2_500,
      cacheReadTokens: 16_000,
      outputTokens: 1_500,
      contextPct: 0,
      contextTokens: "18.5k",
      contextUsedTokens: 18_500,
    },
  });

  const html = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(SessionTelemetryStrip, {
        session: roSession,
        activeModelsCount: 1,
        showModel: true,
      }),
    ),
  );

  assert.match(html, /data-testid="sts-model-badge"/);
  assert.match(html, /gemini-4-flash/);
  assert.match(html, /medium/);
  assert.match(html, /20\.0k tok/);
  assert.doesNotMatch(html, /— TPS/);
  assert.match(html, /缓存 86%/);
  assert.match(html, /上下文 18\.5k/);
  assert.doesNotMatch(html, />0%</);
  assert.doesNotMatch(html, /\/compact/);
});

test("ConversationPane renders telemetry strip with model badge for read-only subagents and archived sessions", () => {
  const roSubagent = makeSession("sub-ro-pane", {
    origin: "subagent",
    parentSessionId: "parent-1",
    subagentMode: "one-shot",
    provider: "openai",
    model: "gpt-5.4",
    effort: "high",
    telemetry: {
      hostName: "本机",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 48.2,
      cacheHitPct: 75,
      uncachedInputTokens: 5_000,
      cacheReadTokens: 15_000,
      outputTokens: 1_200,
      contextPct: 25,
      contextTokens: "50.0k",
      contextUsedTokens: 50_000,
      contextWindow: 200_000,
    },
  });
  const parent = makeSession("parent-1");
  const snapshot = makeSnapshot({
    sessions: [parent, roSubagent],
    activeSessionId: roSubagent.id,
    messagesBySession: { [roSubagent.id]: [] },
  });

  const roHtml = withMockWindow(() =>
    renderToStaticMarkup(
      React.createElement(
        MetisBridgeProvider,
        null,
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(ConversationPane, {
            snapshot,
            session: roSubagent,
            sidebarOpen: true,
            onRenameSession: () => {},
            onArchiveToggle: () => {},
            onCreateSession: () => {},
            onSendPrompt: () => {},
            onStopRun: () => {},
            onResolveApproval: () => {},
            onAnswerQuestion: () => {},
            onReconnectHost: () => {},
            onCompactContext: () => {},
          }),
        ),
      ),
    ),
  );

  assert.match(roHtml, /data-testid="subagent-readonly-bar"/);
  assert.match(roHtml, /data-testid="session-telemetry-strip"/);
  assert.match(roHtml, /data-testid="sts-model-badge"/);
  assert.match(roHtml, /gpt-5\.4/);
  assert.match(roHtml, /high/);
  assert.match(roHtml, /48\.2 TPS/);
  assert.match(roHtml, /缓存 75%/);
  assert.match(roHtml, /25%/);

  // Archived session also renders read-only telemetry strip with model badge
  const archivedSession = makeSession("arch-1", {
    archived: true,
    status: "archived",
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    telemetry: {
      hostName: "本机",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 50,
      uncachedInputTokens: 4_000,
      cacheReadTokens: 4_000,
      outputTokens: 1_000,
      contextPct: 10,
      contextTokens: "20.0k",
      contextUsedTokens: 20_000,
      contextWindow: 200_000,
    },
  });
  const archSnapshot = makeSnapshot({
    sessions: [archivedSession],
    activeSessionId: archivedSession.id,
    messagesBySession: { [archivedSession.id]: [] },
  });
  const archHtml = withMockWindow(() =>
    renderToStaticMarkup(
      React.createElement(
        MetisBridgeProvider,
        null,
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(ConversationPane, {
            snapshot: archSnapshot,
            session: archivedSession,
            sidebarOpen: true,
            onRenameSession: () => {},
            onArchiveToggle: () => {},
            onCreateSession: () => {},
            onSendPrompt: () => {},
            onStopRun: () => {},
            onResolveApproval: () => {},
            onAnswerQuestion: () => {},
            onReconnectHost: () => {},
            onCompactContext: () => {},
          }),
        ),
      ),
    ),
  );

  assert.match(archHtml, /data-testid="archived-composer-bar"/);
  assert.match(archHtml, /data-testid="sts-model-badge"/);
  assert.match(archHtml, /claude-sonnet-4-6/);
  assert.match(archHtml, /9\.0k tok/);

  // Continuable subagent in FloatingComposer shows read-only model badge even though ModelPicker is hidden
  const contSubagent = makeSession("sub-cont-1", {
    origin: "subagent",
    parentSessionId: "parent-1",
    subagentMode: "continuable",
    provider: "deepseek",
    model: "deepseek-reasoner",
    effort: "high",
    telemetry: {
      hostName: "本机",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 32,
      cacheHitPct: 60,
      uncachedInputTokens: 2_000,
      cacheReadTokens: 3_000,
      outputTokens: 800,
      contextPct: 12,
      contextTokens: "15.0k",
      contextUsedTokens: 15_000,
      contextWindow: 128_000,
    },
  });
  const contHtml = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(FloatingComposer, {
        session: contSubagent,
        disabled: false,
        onSend: () => {},
        onStop: () => {},
      }),
    ),
  );

  assert.match(contHtml, /data-testid="sts-model-badge"/);
  assert.match(contHtml, /deepseek-reasoner/);
  assert.match(contHtml, /high/);
  assert.match(contHtml, /32 TPS/);
});

test("mergeNodeSessions merges newly populated idle telemetry, preserves imageLimits, and retains WeakMap projection flags across refreshes (C2)", () => {
  const ws = normalizeWorkspaces({
    items: [{ id: "ws-1", title: "metis", path: "/work/metis" }],
  });
  const state = makeSnapshot({ hosts: [host] });

  // 1. First refresh: session is running with empty summary telemetry
  const runningIncoming = normalizeSessions(
    {
      sessions: [
        {
          sessionId: "s-hydrate-1",
          cwd: "/work/metis",
          running: true,
        },
      ],
    },
    host,
    ws,
  );
  let merged = mergeNodeSessions([], "local", runningIncoming, state);
  assert.equal(merged.length, 1);
  // Stream projection populates imageLimits on existing session
  merged[0]!.imageLimits = {
    maxImageBytes: 8_000_000,
    maxImagesPerMessage: 6,
    mediaTypes: ["image/png", "image/jpeg"],
  };

  // 2. Second refresh: session transitions running -> idle with populated summary projections
  const idlePopulated = normalizeSessions(
    {
      sessions: [
        {
          sessionId: "s-hydrate-1",
          cwd: "/work/metis",
          running: false,
          projections: {
            values: {
              tokenUsage: {
                uncachedInputTokens: 6_000,
                cacheReadTokens: 24_000,
                cacheWriteTokens: 1_500,
                outputTokens: 1_800,
              },
              contextPressure: {
                contextWindow: 200_000,
                projectedTokens: 40_000,
              },
              contextBreakdown: {
                systemTokens: 5_000,
                toolsTokens: 10_000,
                messageTokens: 25_000,
              },
              sessionStats: {
                decodeTokens: 900,
                decodeMs: 15_000,
                ttftMs: 900,
                ttftSteps: 3,
                llmMs: 16_000,
                toolMs: 2_500,
              },
            },
          },
        },
      ],
    },
    host,
    ws,
  );
  merged = mergeNodeSessions(merged, "local", idlePopulated, state);
  const sAfterIdle = merged[0]!;
  assert.equal(sAfterIdle.status, "idle");
  assert.equal(sAfterIdle.telemetry.uncachedInputTokens, 6_000);
  assert.equal(sAfterIdle.telemetry.cacheReadTokens, 24_000);
  assert.equal(sAfterIdle.telemetry.cacheWriteTokens, 1_500);
  assert.equal(sAfterIdle.telemetry.outputTokens, 1_800);
  assert.equal(sAfterIdle.telemetry.cacheHitPct, 76);
  assert.equal(sAfterIdle.telemetry.contextUsedTokens, 40_000);
  assert.equal(sAfterIdle.telemetry.contextWindow, 200_000);
  assert.equal(sAfterIdle.telemetry.contextPct, 20);
  assert.equal(sAfterIdle.telemetry.tokPerSec, 60);
  assert.equal(sAfterIdle.telemetry.ttftMs, 300);
  assert.equal(sAfterIdle.telemetry.llmMs, 16_000);
  assert.equal(sAfterIdle.telemetry.toolMs, 2_500);
  assert.equal(sAfterIdle.telemetry.systemTokens, 5_000);
  assert.equal(sAfterIdle.telemetry.toolsTokens, 10_000);
  assert.equal(sAfterIdle.telemetry.messageTokens, 25_000);
  assert.deepEqual(sAfterIdle.imageLimits, {
    maxImageBytes: 8_000_000,
    maxImagesPerMessage: 6,
    mediaTypes: ["image/png", "image/jpeg"],
  });

  // 3. Third refresh: incoming summary has empty telemetry -> must preserve richer fields + imageLimits + WeakMap flags!
  const emptyRefresh = normalizeSessions(
    {
      sessions: [
        {
          sessionId: "s-hydrate-1",
          cwd: "/work/metis",
          running: false,
        },
      ],
    },
    host,
    ws,
  );
  merged = mergeNodeSessions(merged, "local", emptyRefresh, state);
  const sAfterEmpty = merged[0]!;
  assert.equal(sAfterEmpty.telemetry.outputTokens, 1_800);
  assert.equal(sAfterEmpty.telemetry.contextUsedTokens, 40_000);
  assert.equal(sAfterEmpty.telemetry.tokPerSec, 60);
  assert.deepEqual(sAfterEmpty.imageLimits, {
    maxImageBytes: 8_000_000,
    maxImagesPerMessage: 6,
    mediaTypes: ["image/png", "image/jpeg"],
  });

  // WeakMap projection flags survived mergeNodeSessions: single-step usage must NOT clobber cumulative counters!
  applyUsageToTelemetry(sAfterEmpty.telemetry, {
    inputTokens: 120,
    cacheReadTokens: 300,
    outputTokens: 45,
  });
  assert.equal(sAfterEmpty.telemetry.uncachedInputTokens, 6_000);
  assert.equal(sAfterEmpty.telemetry.cacheReadTokens, 24_000);
  assert.equal(sAfterEmpty.telemetry.outputTokens, 1_800);
  assert.equal(sAfterEmpty.telemetry.contextUsedTokens, 40_000);
});

test("normalizeChatHistory accumulates multi-step assistant usage while setting contextUsedTokens from latest step (R5)", () => {
  const telemetry = makeEmptyTelemetry();
  normalizeChatHistory(
    {
      records: [
        {
          type: "request/context",
          seq: 1,
          data: { contextWindow: 100_000 },
        },
        {
          type: "assistant/message",
          seq: 2,
          data: {
            message: { role: "assistant", content: "Step 1" },
            usage: {
              inputTokens: 1_000,
              cacheReadTokens: 0,
              cacheWriteTokens: 500,
              outputTokens: 200,
            },
          },
        },
        {
          type: "assistant/message",
          seq: 3,
          data: {
            message: { role: "assistant", content: "Step 2" },
            usage: {
              inputTokens: 300,
              cacheReadTokens: 1_700,
              cacheWriteTokens: 200,
              outputTokens: 350,
            },
          },
        },
        {
          type: "assistant/message",
          seq: 4,
          data: {
            message: { role: "assistant", content: "Step 3" },
            usage: {
              inputTokens: 200,
              cacheReadTokens: 2_300,
              cacheWriteTokens: 0,
              outputTokens: 450,
            },
          },
        },
      ],
    },
    telemetry,
  );

  // Cumulative sums across all 3 steps:
  // uncachedInput: 1000 + 300 + 200 = 1500
  // cacheRead: 0 + 1700 + 2300 = 4000
  // cacheWrite: 500 + 200 + 0 = 700
  // output: 200 + 350 + 450 = 1000
  // cumulativeIn = 6200 => cacheHitPct = round(4000 / 6200 * 100) = 65
  // latest step total input = 200 + 2300 + 0 = 2500 => contextPct = round(2500 / 100000 * 100) = 3
  assert.equal(telemetry.uncachedInputTokens, 1_500);
  assert.equal(telemetry.cacheReadTokens, 4_000);
  assert.equal(telemetry.cacheWriteTokens, 700);
  assert.equal(telemetry.outputTokens, 1_000);
  assert.equal(telemetry.cacheHitPct, 65);
  assert.equal(telemetry.contextWindow, 100_000);
  assert.equal(telemetry.contextUsedTokens, 2_500);
  assert.equal(telemetry.contextPct, 3);

  // Direct accumulateUsageToTelemetry respects projection flags when set
  const protectedTel = makeEmptyTelemetry();
  applyProjectionsToTelemetry(protectedTel, {
    tokenUsage: {
      uncachedInputTokens: 9_000,
      cacheReadTokens: 1_000,
      outputTokens: 500,
    },
    contextPressure: {
      contextWindow: 100_000,
      projectedTokens: 10_000,
    },
  });
  accumulateUsageToTelemetry(protectedTel, {
    inputTokens: 100,
    outputTokens: 50,
  });
  assert.equal(protectedTel.uncachedInputTokens, 9_000);
  assert.equal(protectedTel.outputTokens, 500);
  assert.equal(protectedTel.contextUsedTokens, 10_000);
});
