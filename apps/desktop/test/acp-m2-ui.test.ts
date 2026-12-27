import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type {
  HostElicitationFormSchema,
  HostSessionConfigOption,
  MetisPlanSnapshot,
} from "@metis/protocol/runtime";
import type {
  DesktopSnapshot,
  ExternalEngineInfo,
  HostNode,
  PendingQuestion,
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
const { buildExternalModelEntries, createAcpSessionPoller } = await import(
  "../renderer/bridge/electron-acp.ts"
);
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const { SessionPlanStrip, summarizeSessionPlan } = await import(
  "../renderer/components/SessionPlanStrip.tsx"
);
const { SessionOptionsPopover } = await import(
  "../renderer/components/SessionOptionsPopover.tsx"
);
const { BottomDock } = await import("../renderer/components/BottomDock.tsx");
const {
  buildInitialElicitationValues,
  hasElicitationFormInput,
  inspectElicitationUrl,
  validateElicitationForm,
} = await import("../renderer/components/elicitation-utils.ts");
const { createDesktopCommands } = await import(
  "../renderer/useDesktopCommands.ts"
);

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

test("SessionPlanStrip renders null when empty, compact collapsed strip, expanded checklist with high-priority dot, completed convergence, and BottomDock yield", () => {
  // 1. Empty / null renders nothing
  assert.equal(
    renderToStaticMarkup(
      React.createElement(SessionPlanStrip, { sessionId: "s1", plan: null }),
    ),
    "",
  );
  assert.equal(
    renderToStaticMarkup(
      React.createElement(SessionPlanStrip, {
        sessionId: "s1",
        plan: { entries: [] },
      }),
    ),
    "",
  );

  // 2. Working plan collapsed by default with offline badge
  const activePlan: MetisPlanSnapshot = {
    planId: "p-1",
    entries: [
      { id: "1", content: "Inspect protocol", status: "completed" },
      {
        id: "2",
        content: "Build Desktop plan strip",
        status: "in_progress",
        priority: "high",
      },
      { id: "3", content: "Run verification", status: "pending", priority: "low" },
    ],
  };
  const summary = summarizeSessionPlan(activePlan);
  assert.ok(summary);
  assert.equal(summary.tone, "working");
  assert.equal(summary.glyph, "◉");
  assert.equal(summary.headline, "计划 1/3 · Build Desktop plan strip");
  assert.equal(summary.progressPct, 33);

  const collapsedHtml = renderToStaticMarkup(
    React.createElement(SessionPlanStrip, {
      sessionId: "s1",
      plan: activePlan,
      hostOffline: true,
    }),
  );
  assert.match(collapsedHtml, /data-testid="session-plan-strip"/);
  assert.match(collapsedHtml, /data-expanded="false"/);
  assert.match(collapsedHtml, /计划 1\/3 · Build Desktop plan strip/);
  assert.match(collapsedHtml, /g l/);
  assert.match(collapsedHtml, /data-testid="plan-strip-offline"/);
  assert.doesNotMatch(collapsedHtml, /data-testid="session-plan-drawer"/);

  // 3. Expanded drawer renders full checklist & high-priority dot ONLY for priority === 'high'
  const expandedHtml = renderToStaticMarkup(
    React.createElement(SessionPlanStrip, {
      sessionId: "s1",
      plan: activePlan,
      defaultExpanded: true,
    }),
  );
  assert.match(expandedHtml, /data-expanded="true"/);
  assert.match(expandedHtml, /data-testid="session-plan-drawer"/);
  assert.match(expandedHtml, /Inspect protocol/);
  assert.match(expandedHtml, /Build Desktop plan strip/);
  assert.match(expandedHtml, /Run verification/);
  const highPriorityMatches = expandedHtml.match(
    /data-testid="plan-step-high-priority"/g,
  );
  assert.equal(highPriorityMatches?.length, 1);

  // 4. BottomDock active forces compact collapsed single line even if defaultExpanded
  const dockYieldHtml = renderToStaticMarkup(
    React.createElement(SessionPlanStrip, {
      sessionId: "s1",
      plan: activePlan,
      defaultExpanded: true,
      hasBottomDock: true,
    }),
  );
  assert.match(dockYieldHtml, /data-expanded="false"/);
  assert.doesNotMatch(dockYieldHtml, /data-testid="session-plan-drawer"/);

  // 5. All completed converges to quiet ✓ 计划已完成 n/n
  const completedPlan: MetisPlanSnapshot = {
    entries: [
      { id: "1", content: "Step A", status: "completed" },
      { id: "2", content: "Step B", status: "completed" },
    ],
  };
  const completedHtml = renderToStaticMarkup(
    React.createElement(SessionPlanStrip, {
      sessionId: "s1",
      plan: completedPlan,
    }),
  );
  assert.match(completedHtml, /data-tone="completed"/);
  assert.match(completedHtml, /计划已完成 2\/2/);
});

test("BottomDock form elicitation renders shallow JSON schema controls and validates bounds/types accurately", () => {
  const schema: HostElicitationFormSchema = {
    type: "object",
    title: "Deploy Config",
    properties: {
      env: {
        type: "string",
        title: "Environment",
        enum: ["dev", "staging", "prod"],
        enumNames: ["Dev", "Staging", "Prod"],
        default: "staging",
      },
      region: {
        type: "string",
        title: "Region",
        enum: ["us-east", "us-west", "eu-west", "ap-east", "ap-south"],
      },
      apiKey: {
        type: "string",
        title: "API Key",
        format: "password",
        minLength: 6,
      },
      replicas: {
        type: "integer",
        title: "Replicas",
        minimum: 1,
        maximum: 10,
        default: 2,
      },
      dryRun: {
        type: "boolean",
        title: "Dry Run",
        description: "Preview without mutating",
        default: true,
      },
      tags: {
        type: "array",
        title: "Tags",
        items: {
          type: "string",
          enum: ["canary", "metrics", "trace"],
        },
      },
    },
    required: ["env", "region", "apiKey"],
  };

  // Initial values & dirty detection
  const initial = buildInitialElicitationValues(schema);
  assert.equal(initial.env, "staging");
  assert.equal(initial.replicas, 2);
  assert.equal(initial.dryRun, true);
  assert.equal(hasElicitationFormInput(schema, initial), false);
  assert.equal(
    hasElicitationFormInput(schema, { ...initial, apiKey: "secret-123" }),
    true,
  );

  // Validation catches required, minLength, integer, and max bounds
  const bad = validateElicitationForm(schema, {
    ...initial,
    apiKey: "123",
    replicas: "2.5",
  });
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.region);
  assert.ok(bad.errors.apiKey);
  assert.ok(bad.errors.replicas);

  // Valid values normalize types cleanly
  const good = validateElicitationForm(schema, {
    ...initial,
    region: "us-east",
    apiKey: "secret-token",
    replicas: "4",
    tags: ["canary"],
  });
  assert.equal(good.valid, true);
  assert.deepEqual(good.content, {
    env: "staging",
    region: "us-east",
    apiKey: "secret-token",
    replicas: 4,
    dryRun: true,
    tags: ["canary"],
  });

  // Render BottomDock in form mode
  const snap = buildInitialLiveSnapshot();
  snap.hosts = [makeHost()];
  snap.sessions = [makeSession("s-form", { status: "question" })];
  snap.activeSessionId = "s-form";
  const formQuestion: PendingQuestion = {
    id: "elicit-form-1",
    sessionId: "s-form",
    mode: "form",
    title: "Deploy Config",
    message: "Fill in deployment parameters",
    prompt: "Fill in deployment parameters",
    schema,
    options: [],
    source: "acp",
  };
  const html = renderToStaticMarkup(
    wrapProviders(
      React.createElement(BottomDock, {
        approval: null,
        question: formQuestion,
        onResolveApproval: () => {},
        onAnswerQuestion: () => {},
      }),
      snap,
    ),
  );
  assert.match(html, /data-testid="elicitation-form-dock"/);
  assert.match(html, /dock-card elicitation/);
  assert.match(html, /role="radiogroup"/); // enum <= 4 chips
  assert.match(html, /role="combobox"/); // enum > 4 MetisSelect combobox
  assert.doesNotMatch(html, /<select/); // zero native <select> elements
  assert.match(html, /type="password"/); // password field
  assert.match(html, /aria-label="显示内容"/); // reveal eye toggle
  assert.match(html, /type="number" class="dock-input tnum"/); // tabular-nums number
  assert.match(html, /role="switch"/); // boolean switch
  assert.match(html, /data-testid="elicitation-cancel-btn"/);
  assert.match(html, /data-testid="elicitation-decline-btn"/);
  assert.match(html, /data-testid="elicitation-submit-btn"/);
});

test("BottomDock url elicitation highlights origin, warns on localhost, and blocks unsafe URLs", () => {
  const snap = buildInitialLiveSnapshot();
  snap.hosts = [makeHost()];
  snap.sessions = [makeSession("s-url", { status: "question" })];
  snap.activeSessionId = "s-url";

  // 1. Safe HTTPS URL highlights scheme+host origin
  const httpsCheck = inspectElicitationUrl(
    "https://accounts.example.com/oauth/authorize?client=metis",
  );
  assert.equal(httpsCheck.safe, true);
  assert.equal(httpsCheck.origin, "https://accounts.example.com");
  assert.equal(httpsCheck.remainder, "/oauth/authorize?client=metis");
  assert.equal(httpsCheck.isLocalhost, false);

  const httpsHtml = renderToStaticMarkup(
    wrapProviders(
      React.createElement(BottomDock, {
        approval: null,
        question: {
          id: "q-https",
          sessionId: "s-url",
          mode: "url",
          title: "OAuth Login",
          message: "Authorize in browser",
          prompt: "Authorize in browser",
          url: "https://accounts.example.com/oauth/authorize?client=metis",
          options: [],
          source: "acp",
        },
        onResolveApproval: () => {},
        onAnswerQuestion: () => {},
      }),
      snap,
    ),
  );
  assert.match(httpsHtml, /data-testid="elicitation-url-dock"/);
  assert.match(
    httpsHtml,
    /data-testid="elicitation-url-origin">https:\/\/accounts\.example\.com<\/span>/,
  );
  assert.match(httpsHtml, /data-testid="elicitation-url-open-btn"/);
  assert.doesNotMatch(httpsHtml, /data-testid="elicitation-localhost-warning"/);

  // 2. Localhost HTTP URL shows explicit amber warning
  const localHtml = renderToStaticMarkup(
    wrapProviders(
      React.createElement(BottomDock, {
        approval: null,
        question: {
          id: "q-local",
          sessionId: "s-url",
          mode: "url",
          title: "Local Callback",
          prompt: "Sign in locally",
          url: "http://127.0.0.1:8765/callback?code=abc",
          options: [],
          source: "acp",
        },
        onResolveApproval: () => {},
        onAnswerQuestion: () => {},
      }),
      snap,
    ),
  );
  assert.match(localHtml, /data-testid="elicitation-localhost-warning"/);
  assert.match(localHtml, /data-testid="elicitation-url-open-btn"/);

  // 3. Unsafe URL (javascript: or remote http://) is blocked cleanly with no open button
  for (const unsafeUrl of [
    "javascript:alert(1)",
    "http://evil.example.com/phish",
    "file:///etc/passwd",
  ]) {
    const blockedHtml = renderToStaticMarkup(
      wrapProviders(
        React.createElement(BottomDock, {
          approval: null,
          question: {
            id: "q-unsafe",
            sessionId: "s-url",
            mode: "url",
            title: "Blocked",
            prompt: "Unsafe",
            url: unsafeUrl,
            options: [],
            source: "acp",
          },
          onResolveApproval: () => {},
          onAnswerQuestion: () => {},
        }),
        snap,
      ),
    );
    assert.match(blockedHtml, /data-testid="elicitation-url-blocked"/);
    assert.doesNotMatch(blockedHtml, /data-testid="elicitation-url-open-btn"/);
  }
});

test("SessionOptionsPopover hides when empty, renders [⚙ N] override badge, controls, reset, and offline note", () => {
  // 1. Only canonical options -> hidden
  const canonicalOnly: HostSessionConfigOption[] = [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: "claude-sonnet-4",
      options: [{ value: "claude-sonnet-4", name: "Claude Sonnet 4" }],
    },
    {
      id: "mode",
      name: "Mode",
      category: "mode",
      type: "select",
      currentValue: "default",
      options: [{ value: "default", name: "Default" }],
    },
  ];
  assert.equal(
    renderToStaticMarkup(
      React.createElement(SessionOptionsPopover, {
        sessionId: "s-1",
        configOptions: canonicalOnly,
        open: false,
        onOpenChange: () => {},
      }),
    ),
    "",
  );

  // 2. Extra options with 2 non-default overrides
  const mixedOptions: HostSessionConfigOption[] = [
    ...canonicalOnly,
    {
      id: "sandbox",
      name: "Sandbox",
      type: "select",
      currentValue: "strict",
      defaultValue: "standard",
      options: [
        { value: "off", name: "Off" },
        { value: "standard", name: "Standard" },
        { value: "strict", name: "Strict" },
      ],
    },
    {
      id: "region",
      name: "Endpoint Region",
      type: "select",
      currentValue: "eu",
      defaultValue: "auto",
      options: [
        { value: "auto", name: "Auto" },
        { value: "us", name: "US" },
        { value: "eu", name: "EU" },
        { value: "ap", name: "AP" },
      ],
    },
    {
      id: "web_search",
      name: "Web Search",
      description: "Allow live web queries",
      type: "boolean",
      currentValue: true,
      defaultValue: true,
    },
  ];

  const openHtml = renderToStaticMarkup(
    React.createElement(SessionOptionsPopover, {
      sessionId: "s-1",
      configOptions: mixedOptions,
      disabled: true,
      open: true,
      onOpenChange: () => {},
    }),
  );
  assert.match(openHtml, /class="pop-anchor session-options-anchor"/);
  assert.match(openHtml, /class="popover-menu align-right session-options-popover"/);
  assert.match(openHtml, /data-testid="session-options-trigger"/);
  assert.match(openHtml, /data-testid="session-options-badge">2<\/span>/);
  assert.match(openHtml, /data-testid="session-options-reset-btn"/);
  assert.match(openHtml, /data-testid="session-option-segments-sandbox"/);
  assert.match(openHtml, /data-testid="session-option-select-region"/);
  assert.match(openHtml, /data-testid="session-option-switch-web_search"/);
  assert.match(openHtml, /data-testid="session-options-offline-note"/);
});

test("CommandRegistry registers g l (chord.plan) and g o (chord.sessionOptions) conditionally", () => {
  const planSession = makeSession("s-cmd", {
    plan: {
      entries: [{ id: "1", content: "Run check", status: "in_progress" }],
    },
    configOptions: [
      {
        id: "web_search",
        name: "Web Search",
        type: "boolean",
        currentValue: true,
        defaultValue: false,
      },
    ],
  });
  const snap = buildInitialLiveSnapshot();
  snap.sessions = [planSession];

  const ref = {
    current: {
      snapshot: snap,
      activeSession: planSession,
    } as never,
  };

  // Without flags -> neither chord registered
  const withoutCmds = createDesktopCommands(ref, {
    hasActiveSession: true,
    hasActiveGitSession: false,
    isActiveWorktreeSession: false,
    hasActivePlan: false,
    hasActiveExtraOptions: false,
    hasThemeToggle: false,
  });
  assert.equal(
    withoutCmds.some((c) => c.id === "chord.plan"),
    false,
  );
  assert.equal(
    withoutCmds.some((c) => c.id === "chord.sessionOptions"),
    false,
  );

  // With flags -> both chords registered with exact bindings & guards
  const withCmds = createDesktopCommands(ref, {
    hasActiveSession: true,
    hasActiveGitSession: false,
    isActiveWorktreeSession: false,
    hasActivePlan: true,
    hasActiveExtraOptions: true,
    hasThemeToggle: false,
  });
  const planCmd = withCmds.find((c) => c.id === "chord.plan");
  const optsCmd = withCmds.find((c) => c.id === "chord.sessionOptions");
  assert.ok(planCmd);
  assert.ok(optsCmd);
  assert.deepEqual(planCmd.defaultBindings, ["g l"]);
  assert.deepEqual(optsCmd.defaultBindings, ["g o"]);
  assert.equal(planCmd.when?.({ hasOverlay: false } as never), true);
  assert.equal(planCmd.when?.({ hasOverlay: true } as never), false);
  assert.equal(optsCmd.when?.({ hasOverlay: false } as never), true);
  assert.equal(optsCmd.when?.({ hasOverlay: true } as never), false);
});

test("buildExternalModelEntries omits synthetic default when real models exist from models, session/options, or session configOptions", () => {
  const baseEngine: ExternalEngineInfo = {
    id: "claude",
    displayName: "Claude Code",
    builtin: true,
    enabled: true,
    command: "claude-agent-acp",
    args: [],
    status: "ready",
  };

  // 1. No models anywhere -> emits synthetic fallback default
  const fallbackEntries = buildExternalModelEntries([baseEngine]);
  assert.equal(fallbackEntries.length, 1);
  assert.equal(fallbackEntries[0]?.id, "default");

  // 2. Real models from modelsProbeCommand / engine.models -> no synthetic default
  const probedEntries = buildExternalModelEntries([
    {
      ...baseEngine,
      models: [
        { id: "default", displayName: "Fallback" },
        { id: "claude-sonnet-4", displayName: "Claude Sonnet 4" },
        { id: "claude-opus-4", displayName: "Claude Opus 4" },
      ],
    },
  ]);
  assert.deepEqual(
    probedEntries.map((e) => e.id),
    ["claude-sonnet-4", "claude-opus-4"],
  );

  // 3. Real models from session/options (engine.defaultConfigOptions) -> no synthetic default
  const sessionOptionsEntries = buildExternalModelEntries([
    {
      ...baseEngine,
      defaultConfigOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "gemini-2.5-pro",
          options: [
            { value: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
            { value: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
          ],
        },
        {
          id: "thought_level",
          name: "Effort",
          category: "thought_level",
          type: "select",
          currentValue: "high",
          options: [
            { value: "low", name: "Low" },
            { value: "high", name: "High" },
          ],
        },
      ],
    },
  ]);
  assert.deepEqual(
    sessionOptionsEntries.map((e) => e.id),
    ["gemini-2.5-pro", "gemini-2.5-flash"],
  );
  assert.equal(sessionOptionsEntries[0]?.reasoning.kind, "levels");

  // 4. Real models from active session configOptions -> no synthetic default
  const fromSessionEntries = buildExternalModelEntries(
    [baseEngine],
    [
      makeSession("acp-claude-1", {
        provider: "acp:claude",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "claude-sonnet-4.5",
            options: [
              { value: "claude-sonnet-4.5", name: "Claude Sonnet 4.5" },
            ],
          },
        ],
      }),
    ],
  );
  assert.deepEqual(
    fromSessionEntries.map((e) => e.id),
    ["claude-sonnet-4.5"],
  );
});

test("createAcpSessionPoller syncs plan, configOptions, pendingElicitations, and replaces synthetic default model", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost("local", "本机")];
  state.modelCatalogByNode.local = [
    {
      id: "default",
      provider: "acp:agy",
      providerName: "Antigravity",
      displayName: "Antigravity (Default)",
      reasoning: { kind: "none" },
      configured: true,
    },
  ];
  state.sessions = [
    makeSession("acp-agy-1", {
      provider: "acp:agy",
      status: "running",
    }),
  ];

  let pollCount = 0;
  const poller = createAcpSessionPoller({
    state,
    emit: () => {},
    api: {
      runtime: {
        engines: async () => ({ ok: true, data: { engines: [] } }),
        sessionEvents: async () => {
          pollCount += 1;
          if (pollCount === 1) {
            return {
              ok: true,
              data: {
                sessionId: "acp-agy-1",
                protocol: "acp",
                state: "question",
                lastSeq: 2,
                hasMore: false,
                events: [
                  {
                    seq: 1,
                    sessionId: "acp-agy-1",
                    protocol: "acp",
                    timestampMs: 1_700_000_000_100,
                    kind: "plan_update",
                    plan: {
                      entries: [
                        { id: "s1", content: "Analyze", status: "completed" },
                        { id: "s2", content: "Patch", status: "in_progress" },
                      ],
                    },
                    entries: [
                      { id: "s1", content: "Analyze", status: "completed" },
                      { id: "s2", content: "Patch", status: "in_progress" },
                    ],
                  },
                  {
                    seq: 2,
                    sessionId: "acp-agy-1",
                    protocol: "acp",
                    timestampMs: 1_700_000_000_200,
                    kind: "state_change",
                    configOptions: [
                      {
                        id: "model",
                        name: "Model",
                        category: "model",
                        type: "select",
                        currentValue: "gemini-pro",
                        options: [
                          { value: "gemini-pro", name: "Gemini Pro" },
                          { value: "gemini-flash", name: "Gemini Flash" },
                        ],
                      },
                      {
                        id: "web_search",
                        name: "Web Search",
                        type: "boolean",
                        currentValue: true,
                        defaultValue: false,
                      },
                    ],
                  },
                ],
                pendingQuestions: [
                  {
                    requestId: "elicit-1",
                    sessionId: "acp-agy-1",
                    mode: "url",
                    title: "Authenticate",
                    message: "Open browser to continue",
                    url: "https://auth.example.com/device",
                    awaitingExternal: true,
                    source: "acp",
                  },
                ],
              },
            };
          }
          return {
            ok: true,
            data: {
              sessionId: "acp-agy-1",
              protocol: "acp",
              state: "running",
              lastSeq: 3,
              hasMore: false,
              events: [
                {
                  seq: 3,
                  sessionId: "acp-agy-1",
                  protocol: "acp",
                  timestampMs: 1_700_000_001_000,
                  kind: "question_resolved",
                  requestId: "elicit-1",
                  status: "completed",
                },
              ],
              pendingQuestions: [],
            },
          };
        },
      } as never,
    },
  });

  try {
    await poller.pollOnce("local", "acp-agy-1");
    const sess = state.sessions[0]!;
    assert.equal(sess.plan?.entries.length, 2);
    assert.equal(sess.configOptions?.length, 2);
    assert.equal(sess.status, "question");
    assert.equal(state.pendingQuestionsBySession["acp-agy-1"]?.id, "elicit-1");
    assert.equal(state.pendingQuestionsBySession["acp-agy-1"]?.mode, "url");
    // Synthetic `default` model replaced by real models from config_options!
    assert.deepEqual(
      state.modelCatalogByNode.local
        ?.filter((m) => m.provider === "acp:agy")
        .map((m) => m.id),
      ["gemini-pro", "gemini-flash"],
    );

    // Second poll receives elicitation_complete -> clears pending question
    await poller.pollOnce("local", "acp-agy-1");
    assert.equal(state.pendingQuestionsBySession["acp-agy-1"], undefined);
    assert.equal(sess.status, "running");
  } finally {
    poller.dispose();
  }
});
