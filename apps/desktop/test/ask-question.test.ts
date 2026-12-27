import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  MetisWorkService,
  createDshEngineRuntime,
  normalizeAcpEventsToMetis,
  normalizeDshEventsToMetis,
} from "@metis/agent-server";
import { safeRemoveTree } from "../../../scripts/safe-rm.mjs";
import type {
  BridgePendingInteractionDto,
  DesktopSnapshot,
  HostNode,
  PendingQuestion,
  RendererBridge,
  SessionItem,
  ToolCallItem,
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
      !/\.[cm]?[jt]sx?$/i.test(specifier) &&
      context.parentURL?.includes("/renderer/")
    ) {
      for (const ext of [".ts", ".tsx"]) {
        try {
          const candidate = new URL(`${specifier}${ext}`, context.parentURL);
          if (existsSync(fileURLToPath(candidate))) {
            return {
              url: pathToFileURL(fileURLToPath(candidate)).href,
              shortCircuit: true,
            };
          }
        } catch {
          // Fall through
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

const { NodeWaterfallRegistry, normalizeQuestionAnswer } = await import(
  "../src/node-rpc-waterfall.ts"
);
const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { applyElectronStreamBatch } = await import(
  "../renderer/bridge/electron-stream.ts"
);
const { normalizeAcpPendingElicitation } = await import(
  "../renderer/bridge/electron-acp.ts"
);
const { buildDesktopToolViewPayload } = await import(
  "../renderer/bridge/tool-call-classifier.ts"
);
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const {
  BottomDock,
  applyQuestionCustomInput,
  applyQuestionOptionToggle,
  buildQuestionSubmissionAnswer,
  buildQuestionSubmissionBundle,
  findNextUnansweredQuestionIndex,
  resolveQuestionCustomPlaceholder,
  resolveQuestionItems,
  resolveQuestionSubmitCopy,
  shouldUseSingleColumnQuestionOptions,
} = await import("../renderer/components/BottomDock.tsx");
const { PendingEnvelopeCard } = await import(
  "../renderer/components/PendingEnvelopeCard.tsx"
);
const { AskUserToolCard } = await import(
  "../renderer/components/ToolCallCards.tsx"
);
const { mergeBridgePendingInteractions } = await import(
  "../renderer/components/bridge-view-utils.ts"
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

test("NodeWaterfallRegistry -> applyElectronStreamBatch -> BottomDock renders options, header, detail, multiSelect, multi-question tabs, and hides 1-4 hint on zero options", async () => {
  const emitted: Array<{
    type: string;
    nodeId?: string;
    sessionId?: string;
    timestamp: number;
    payload?: unknown;
  }> = [];
  let waterfallHandler:
    | ((payload: unknown, meta: { agentId?: string; signal?: AbortSignal }) => unknown)
    | null = null;
  const fakeHandle = {
    onWaterfall(
      name: string,
      handler: (payload: unknown, meta: { agentId?: string; signal?: AbortSignal }) => unknown,
    ) {
      if (name === "user-questions/request") waterfallHandler = handler;
      return () => {};
    },
    invoke: async () => ({ ok: true }),
  };

  const registry = new NodeWaterfallRegistry(
    "local",
    fakeHandle as never,
    (ev) => emitted.push(ev),
    () => 1_700_000_000_000,
    () => "q-gen-1",
  );

  try {
    assert.ok(waterfallHandler, "waterfall listener should register");
    const answerPromise = waterfallHandler!(
      {
        wait: { callId: "call-e2e-1" },
        questions: [
          {
            id: "db",
            header: "Database",
            question: "Select primary storage?",
            detail: "Used for persistent session metadata",
            multiSelect: false,
            options: [
              { label: "PostgreSQL", description: "Full ACID SQL" },
              { label: "SQLite", description: "Zero-config local DB" },
            ],
          },
          {
            id: "modules",
            header: "Modules",
            question: "Select optional modules",
            multiSelect: true,
            options: [
              { label: "Telemetry", description: "OpenTelemetry traces" },
              { label: "Audit", description: "Immutable audit log" },
            ],
          },
        ],
      },
      { agentId: "s-e2e" },
    ) as Promise<unknown>;

    const reqEv = emitted.find((e) => e.type === "question.requested");
    assert.ok(reqEv);

    const state = buildInitialLiveSnapshot();
    state.hosts = [makeHost()];
    state.sessions = [makeSession("s-e2e", { status: "running" })];
    state.activeSessionId = "s-e2e";

    applyElectronStreamBatch(
      {
        seq: 1,
        flushedAt: 1_700_000_000_000,
        events: [reqEv],
      },
      state,
      {
        onCoordinator: () => {},
        onHydrateNode: () => {},
        onRefreshModelsAndSettings: () => {},
      },
    );

    const pendingQ = state.pendingQuestionsBySession["s-e2e"];
    assert.ok(pendingQ, "real DSH question.requested must populate pendingQuestionsBySession");
    assert.equal(pendingQ.id, "call-e2e-1");
    assert.equal(pendingQ.questions?.length, 2);
    assert.equal(pendingQ.options.length, 2);

    // 1. Render multi-question batch in BottomDock
    const batchHtml = renderToStaticMarkup(
      wrapProviders(
        React.createElement(BottomDock, {
          approval: null,
          question: pendingQ,
          onResolveApproval: () => {},
          onAnswerQuestion: () => {},
        }),
        state,
      ),
    );
    assert.match(batchHtml, /data-testid="question-dock"/);
    assert.match(batchHtml, /data-testid="question-step-tabs"/);
    assert.match(batchHtml, /data-testid="question-step-tab-0"/);
    assert.match(batchHtml, /data-testid="question-step-tab-1"/);
    assert.match(batchHtml, /Database/);
    assert.match(batchHtml, /Modules/);
    assert.match(batchHtml, /Select primary storage\?/);
    assert.match(batchHtml, /data-testid="question-detail"/);
    assert.match(batchHtml, /Used for persistent session metadata/);
    assert.match(batchHtml, /PostgreSQL/);
    assert.match(batchHtml, /Full ACID SQL/);
    assert.match(batchHtml, /1–2 选择 · O 自定义/);
    assert.match(batchHtml, /data-testid="question-next-btn"/);
    assert.match(batchHtml, /data-testid="question-submit-all-btn"/);
    assert.match(batchHtml, /提交全部 \(0\/2\)/);

    // Build submission payload for all questions and pipe through registry.respondQuestion
    const items = resolveQuestionItems(pendingQ);
    const wireAnswer = buildQuestionSubmissionAnswer(pendingQ, items, {
      db: { selected: ["PostgreSQL"], custom: "" },
      modules: { selected: ["Telemetry", "Audit"], custom: "Add Jaeger" },
    });
    await registry.respondQuestion(
      fakeHandle as never,
      "s-e2e",
      "call-e2e-1",
      wireAnswer,
    );
    assert.deepEqual(await answerPromise, {
      answers: [
        { id: "db", selected: ["PostgreSQL"] },
        { id: "modules", selected: ["Telemetry", "Audit"], custom: "Add Jaeger" },
      ],
    });

    // 2. Single-question multiSelect renders checkboxes, 可多选 badge, and 提交选择 button
    const multiSingleQ: PendingQuestion = {
      id: "call-multi-1",
      sessionId: "s-e2e",
      prompt: "Pick lint targets",
      header: "Quality",
      detail: "Multiple choices allowed",
      multiSelect: true,
      options: [
        { key: "1", label: "ESLint", detail: "JS/TS lint" },
        { key: "2", label: "Typecheck", detail: "tsc --noEmit" },
        { key: "3", label: "Secrets", detail: "Credential scan" },
      ],
      source: "dsh",
    };
    const multiHtml = renderToStaticMarkup(
      wrapProviders(
        React.createElement(BottomDock, {
          approval: null,
          question: multiSingleQ,
          onResolveApproval: () => {},
          onAnswerQuestion: () => {},
        }),
        state,
      ),
    );
    assert.match(multiHtml, /data-testid="question-header-badge"/);
    assert.match(multiHtml, /Quality/);
    assert.match(multiHtml, /data-testid="question-multiselect-badge"/);
    assert.match(multiHtml, /可多选/);
    assert.match(multiHtml, /1–3 多选 · O 自定义/);
    assert.match(multiHtml, /role="checkbox"/);
    assert.match(multiHtml, /提交选择/);

    // 3. Zero-option free-text question MUST NOT show misleading "1–4 选择 · O 自定义"
    const freeTextQ: PendingQuestion = {
      id: "call-free-1",
      sessionId: "s-e2e",
      prompt: "Provide release notes summary",
      options: [],
      source: "dsh",
    };
    const freeHtml = renderToStaticMarkup(
      wrapProviders(
        React.createElement(BottomDock, {
          approval: null,
          question: freeTextQ,
          onResolveApproval: () => {},
          onAnswerQuestion: () => {},
        }),
        state,
      ),
    );
    assert.equal(freeHtml.includes("1–4"), false);
    assert.match(freeHtml, /输入回答 · ↵ 提交/);
    assert.equal(freeHtml.includes('class="dock-options"'), false);
  } finally {
    registry.dispose();
  }
});

test("electron-acp normalizeAcpPendingElicitation preserves options/questions and parses oneOf/items.anyOf titled enums", () => {
  const choiceQ = normalizeAcpPendingElicitation(
    {
      requestId: "acp-choice-1",
      mode: "choice",
      prompt: "Pick deployment target",
      options: [
        { label: "Staging", description: "Pre-prod cluster" },
        { label: "Prod", description: "Live traffic" },
      ],
    },
    "acp-codex-1",
  );
  assert.ok(choiceQ);
  assert.equal(choiceQ.mode, "choice");
  assert.deepEqual(choiceQ.options, [
    { key: "1", label: "Staging", detail: "Pre-prod cluster" },
    { key: "2", label: "Prod", detail: "Live traffic" },
  ]);

  const formQ = normalizeAcpPendingElicitation(
    {
      requestId: "acp-form-1",
      mode: "form",
      title: "MCP Config",
      schema: {
        type: "object",
        properties: {
          region: {
            title: "Region",
            oneOf: [
              { const: "us", title: "United States" },
              { const: "eu", title: "Europe" },
            ],
          },
          scopes: {
            type: "array",
            title: "Scopes",
            items: {
              anyOf: [
                { const: "read", title: "Read Only" },
                { const: "write", title: "Read & Write" },
              ],
            },
          },
        },
        required: ["region"],
      },
    },
    "acp-codex-1",
  );
  assert.ok(formQ?.schema);
  assert.deepEqual(formQ.schema.properties.region, {
    type: "string",
    title: "Region",
    enum: ["us", "eu"],
    enumNames: ["United States", "Europe"],
  });
  assert.deepEqual(formQ.schema.properties.scopes, {
    type: "array",
    title: "Scopes",
    items: {
      type: "string",
      enum: ["read", "write"],
      enumNames: ["Read Only", "Read & Write"],
    },
  });
});

test("PendingEnvelopeCard renders choice options (submitting label not key), enumNames in select, and array multi-select chips", () => {
  const formItem: BridgePendingInteractionDto = {
    id: "session:question:acp-1:el-1",
    kind: "session_elicitation",
    source: { sessionId: "acp-1", sessionTitle: "Deploy" },
    blocking: true,
    prompt: "Configure target",
    impact: "Paused",
    payload: {
      kind: "form",
      requestId: "el-1",
      title: "Configure target",
      schema: {
        type: "object",
        properties: {
          env: {
            type: "string",
            title: "Environment",
            enum: ["dev", "prod"],
            enumNames: ["Development", "Production"],
          },
          tags: {
            type: "array",
            title: "Tags",
            items: {
              type: "string",
              enum: ["canary", "metrics"],
              enumNames: ["Canary Rollout", "Metrics Export"],
            },
          },
        },
        required: ["env"],
      },
    },
    actions: [{ id: "accept", label: "提交信息", style: "primary" }],
    createdAt: "2026-12-22T00:00:00.000Z",
  };
  const formHtml = renderToStaticMarkup(
    React.createElement(PendingEnvelopeCard, { item: formItem }),
  );
  assert.match(formHtml, /role="combobox"/);
  assert.match(formHtml, /metis-select-trigger/);
  assert.doesNotMatch(formHtml, /<select/);
  assert.match(formHtml, /class="bridge-form-chips"/);
  assert.match(formHtml, /Canary Rollout/);
  assert.match(formHtml, /Metrics Export/);

  // Multi-question choice envelope renders step tabs and options
  const choiceItem: BridgePendingInteractionDto = {
    id: "session:question:s-1:call-1",
    kind: "session_question",
    source: { sessionId: "s-1", sessionTitle: "Build" },
    blocking: true,
    prompt: "Choose DB",
    impact: "Paused",
    payload: {
      kind: "choice",
      requestId: "call-1",
      prompt: "Choose DB",
      options: [
        { key: "1", label: "PostgreSQL", detail: "Relational" },
        { key: "2", label: "SQLite", detail: "Local" },
      ],
      questions: [
        {
          id: "db",
          header: "Database",
          question: "Choose DB",
          options: [
            { key: "1", label: "PostgreSQL", detail: "Relational" },
            { key: "2", label: "SQLite", detail: "Local" },
          ],
        },
        {
          id: "flags",
          header: "Flags",
          question: "Pick flags",
          multiSelect: true,
          options: [{ key: "1", label: "Verbose" }],
        },
      ],
    } as BridgePendingInteractionDto["payload"],
    actions: [{ id: "reply", label: "回复助手", style: "primary" }],
    createdAt: "2026-12-22T00:00:00.000Z",
  };
  const choiceHtml = renderToStaticMarkup(
    React.createElement(PendingEnvelopeCard, { item: choiceItem }),
  );
  assert.match(choiceHtml, /data-testid="bridge-choice-tabs"/);
  assert.match(choiceHtml, /Database/);
  assert.match(choiceHtml, /Flags/);
  assert.match(choiceHtml, /PostgreSQL/);
  assert.match(choiceHtml, /Relational/);
});

test("tool-call-classifier & AskUserToolCard match DSH answers by q.id, format custom answers, and keep options visible when answered", () => {
  const input = {
    questions: [
      {
        id: "q-db",
        question: "Which database?",
        options: [
          { label: "PostgreSQL", description: "ACID relational DB" },
          { label: "SQLite", description: "Embedded DB" },
        ],
      },
      {
        id: "q-note",
        question: "Any special constraints?",
        options: [
          { label: "None", description: "Default settings" },
          { label: "Strict", description: "Enable strict mode" },
        ],
      },
    ],
  };
  // Out-of-order answers with both custom-only and selected+custom
  const output = {
    answers: [
      { id: "q-note", selected: [], custom: "Must support WAL mode" },
      { id: "q-db", selected: ["PostgreSQL"], custom: "v16+" },
    ],
  };

  const payload = buildDesktopToolViewPayload({
    name: "ask_user",
    toolKind: "ask_user",
    status: "done",
    rawInput: input,
    rawOutput: output,
  });
  assert.deepEqual(payload, {
    kind: "ask_user",
    questions: [
      {
        question: "Which database?",
        options: ["PostgreSQL", "SQLite"],
        optionDescriptions: {
          PostgreSQL: "ACID relational DB",
          SQLite: "Embedded DB",
        },
        answer: "PostgreSQL · v16+",
      },
      {
        question: "Any special constraints?",
        options: ["None", "Strict"],
        optionDescriptions: {
          None: "Default settings",
          Strict: "Enable strict mode",
        },
        answer: "Must support WAL mode",
      },
    ],
  });

  const tool: ToolCallItem = {
    id: "tc-ask-1",
    name: "ask_user",
    toolKind: "ask_user",
    summary: "Which database?",
    status: "done",
    durationMs: 1200,
    viewPayload: payload,
  };
  const html = renderToStaticMarkup(
    React.createElement(AskUserToolCard, {
      tool,
      isExpanded: true,
      onToggle: () => {},
    }),
  );
  assert.match(html, /data-testid="tool-ask-user-options"/);
  assert.match(html, /PostgreSQL/);
  assert.match(html, /ACID relational DB/);
  assert.match(html, /SQLite/);
  assert.match(html, /data-selected="true"/);
  assert.match(html, /v16\+/);
  assert.match(html, /Must support WAL mode/);
});

test("agent-server host-runtime, host-runtime-events, and work-http preserve DSH userQuestions options/questions and ACP oneOf/anyOf schemas", async () => {
  // 1. DSH projection userQuestions.active -> HostSessionSummary & HostSessionEventsResponse & replyQuestion
  const answeredCalls: Array<{ sessionId: string; callId: string; answer: unknown }> = [];
  const dshRuntime = createDshEngineRuntime({
    sessionController: {
      async list() {
        return {
          items: [
            {
              sessionId: "dsh-s1",
              cwd: "/repo/metis",
              running: true,
              projections: {
                values: {
                  userQuestions: {
                    active: [
                      {
                        callId: "call-u-1",
                        state: "open",
                        questions: [
                          {
                            id: "env",
                            header: "Environment",
                            question: "Target environment?",
                            options: [
                              { label: "Staging", description: "Pre-prod" },
                              { label: "Prod", description: "Production" },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                },
              },
            },
          ],
        };
      },
      async events() {
        return { records: [], cursor: 1, hasMore: false };
      },
    },
    userQuestions: {
      async answer(sessionId: string, callId: string, answer: unknown) {
        answeredCalls.push({ sessionId, callId, answer });
        return { ok: true };
      },
    },
  });

  const sessions = await dshRuntime.listSessions();
  assert.equal(sessions[0]?.state, "question");
  assert.equal(sessions[0]?.pendingQuestions?.length, 1);
  assert.equal(sessions[0]?.pendingQuestions?.[0]?.requestId, "call-u-1");
  assert.equal(sessions[0]?.pendingQuestions?.[0]?.options?.[0]?.label, "Staging");
  assert.equal(sessions[0]?.pendingQuestions?.[0]?.questions?.[0]?.id, "env");

  const eventsRes = await dshRuntime.getSessionEvents({ sessionId: "dsh-s1" });
  assert.equal(eventsRes.state, "question");
  assert.equal(eventsRes.pendingQuestions?.[0]?.options?.length, 2);

  await dshRuntime.replyQuestion!({
    sessionId: "dsh-s1",
    requestId: "call-u-1",
    content: { answer: "Staging" },
  });
  assert.deepEqual(answeredCalls, [
    {
      sessionId: "dsh-s1",
      callId: "call-u-1",
      answer: { answers: [{ id: "env", selected: ["Staging"] }] },
    },
  ]);

  // 2. host-runtime-events: ACP oneOf/items.anyOf + DSH ask_user id/custom matching
  const acpEvents = normalizeAcpEventsToMetis("acp-1", [
    {
      seq: 1,
      timestampMs: 1000,
      event: {
        kind: "question_request",
        requestId: "req-1",
        mode: "form",
        schema: {
          type: "object",
          properties: {
            mode: {
              oneOf: [
                { const: "fast", title: "Fast Mode" },
                { const: "safe", title: "Safe Mode" },
              ],
            },
            checks: {
              type: "array",
              items: {
                anyOf: [{ const: "lint", title: "Lint" }],
              },
            },
          },
        },
      },
    },
  ]);
  const qEv = acpEvents[0];
  assert.ok(qEv && qEv.kind === "question_request");
  assert.deepEqual(qEv.schema?.properties.mode?.enumNames, [
    "Fast Mode",
    "Safe Mode",
  ]);
  assert.deepEqual(qEv.schema?.properties.checks?.items?.enumNames, ["Lint"]);

  const dshEvents = normalizeDshEventsToMetis("dsh-1", [
    {
      seq: 1,
      type: "tool/call",
      data: {
        callId: "tc-1",
        name: "ask_user",
        arguments: {
          questions: [
            { id: "q1", question: "First?", options: [{ label: "A", description: "Opt A" }] },
            { id: "q2", question: "Second?", options: [{ label: "B" }] },
          ],
        },
      },
    },
    {
      seq: 2,
      type: "tool/result",
      data: {
        callId: "tc-1",
        name: "ask_user",
        output: {
          answers: [
            { id: "q2", selected: [], custom: "Custom second" },
            { id: "q1", selected: ["A"], custom: "Extra" },
          ],
        },
      },
    },
  ]);
  const resultEv = dshEvents[1];
  assert.ok(resultEv && resultEv.kind === "tool_call");
  assert.deepEqual(resultEv.viewPayload, {
    kind: "ask_user",
    questions: [
      {
        question: "First?",
        options: ["A"],
        optionDescriptions: { A: "Opt A" },
        answer: "A · Extra",
        selected: ["A"],
        custom: "Extra",
        answerKind: "preset_with_supplement",
      },
      {
        question: "Second?",
        options: ["B"],
        answer: "Custom second",
        custom: "Custom second",
        answerKind: "custom_only",
      },
    ],
  });

  // 3. Control Room (work-http.ts) surfaces choice pending envelope WITH options & questions
  const tmpHome = mkdtempSync(join(tmpdir(), "metis-ask-q-"));
  let workSvc: MetisWorkService | undefined;
  try {
    workSvc = new MetisWorkService({
      metisHome: tmpHome,
      hostRuntime: {
        async listSessions() {
          return { sessions };
        },
      } as never,
    });
    const bridgeRes = await workSvc.getBridge({});
    const choiceInteraction = bridgeRes.pendingInteractions.find(
      (i) => i.payload.kind === "choice" && i.payload.requestId === "call-u-1",
    );
    assert.ok(choiceInteraction, "Control Room bridge must expose DSH choice question");
    assert.equal(choiceInteraction.payload.kind, "choice");
    assert.deepEqual(choiceInteraction.payload.options, [
      { key: "1", label: "Staging", detail: "Pre-prod" },
      { key: "2", label: "Prod", detail: "Production" },
    ]);
    const extended = choiceInteraction.payload as typeof choiceInteraction.payload & {
      questions?: Array<{ id: string }>;
    };
    assert.equal(extended.questions?.[0]?.id, "env");
  } finally {
    await workSvc?.dispose();
    safeRemoveTree(tmpHome);
  }
});

test("normalizeQuestionAnswer handles plain text JSON custom strings and empty strings cleanly", () => {
  const res = normalizeQuestionAnswer(
    "call-1",
    '{"notAnAnswer": true}',
    [{ id: "q1", optionLabels: ["Yes", "No"] }],
  );
  assert.deepEqual(res, {
    answers: [{ id: "q1", selected: [], custom: '{"notAnAnswer": true}' }],
  });

  // Empty string omits `custom` (matching structured answer normalization)
  const emptyRes = normalizeQuestionAnswer(
    "call-1",
    "",
    [{ id: "q1", optionLabels: ["Yes", "No"] }],
  );
  assert.deepEqual(emptyRes, {
    answers: [{ id: "q1", selected: [] }],
  });
});

test("buildQuestionSubmissionAnswer emits structured JSON for single-question DSH prompts so selected survives reconnects", () => {
  const singleDshQ: PendingQuestion = {
    id: "call-dsh-single",
    sessionId: "s-1",
    prompt: "Pick runtime?",
    options: [
      { key: "1", label: "Node 24", detail: "LTS" },
      { key: "2", label: "Deno", detail: "Alt" },
    ],
    source: "dsh",
  };
  const items = resolveQuestionItems(singleDshQ);
  const wire = buildQuestionSubmissionAnswer(singleDshQ, items, {
    "call-dsh-single": { selected: ["Node 24"], custom: "" },
  });
  assert.deepEqual(JSON.parse(wire), {
    answers: [{ id: "call-dsh-single", selected: ["Node 24"] }],
  });
  // Post-reconnect fallback (no in-memory option metadata) keeps `selected: ["Node 24"]`
  assert.deepEqual(normalizeQuestionAnswer("call-dsh-single", wire, []), {
    answers: [{ id: "call-dsh-single", selected: ["Node 24"] }],
  });

  // Multi-question Enter navigation wraps from last step back to first unanswered step
  const batchItems = [
    { id: "q1", question: "Q1?", options: [] },
    { id: "q2", question: "Q2?", options: [] },
    { id: "q3", question: "Q3?", options: [] },
  ];
  assert.equal(
    findNextUnansweredQuestionIndex(
      batchItems,
      { q3: { selected: [], custom: "done" } },
      2,
    ),
    0,
  );
  assert.equal(
    findNextUnansweredQuestionIndex(
      batchItems,
      {
        q1: { selected: [], custom: "done" },
        q3: { selected: [], custom: "done" },
      },
      2,
    ),
    1,
  );
});

test("mergeBridgePendingInteractions preserves questions, header, detail, and multiSelect on both merged and live-only choice items", () => {
  const multiQuestions = [
    {
      id: "db",
      header: "Database",
      question: "Select DB?",
      detail: "Primary store",
      multiSelect: false,
      options: [
        { key: "1", label: "PostgreSQL", detail: "ACID" },
        { key: "2", label: "SQLite", detail: "Local" },
      ],
    },
    {
      id: "features",
      header: "Features",
      question: "Enable features",
      detail: "Pick one or more",
      multiSelect: true,
      options: [
        { key: "1", label: "Audit", detail: "Audit logs" },
        { key: "2", label: "Metrics", detail: "Prometheus" },
      ],
    },
  ];

  const sessions = [
    makeSession("s-merged", { status: "question" }),
    makeSession("s-fallback", { status: "question" }),
    makeSession("s-live-only", { status: "question" }),
  ];

  const serverPending: BridgePendingInteractionDto[] = [
    {
      id: "session:question:s-merged:call-m1",
      kind: "session_question",
      source: { sessionId: "s-merged", sessionTitle: "Merged" },
      blocking: true,
      prompt: "Server placeholder",
      impact: "Paused",
      payload: {
        kind: "choice",
        requestId: "live",
        prompt: "Server placeholder",
      },
      actions: [{ id: "reply", label: "发送回复", style: "primary" }],
      createdAt: "2026-12-22T00:00:00.000Z",
    },
    {
      id: "session:question:s-fallback:call-f1",
      kind: "session_question",
      source: { sessionId: "s-fallback", sessionTitle: "Fallback" },
      blocking: true,
      prompt: "Server prompt",
      impact: "Paused",
      payload: {
        kind: "choice",
        requestId: "call-f1",
        prompt: "Server prompt",
        header: "Server Header",
        detail: "Server Detail",
        multiSelect: true,
        options: [{ key: "1", label: "Opt A", detail: "A" }],
        questions: multiQuestions,
      },
      actions: [{ id: "reply", label: "发送回复", style: "primary" }],
      createdAt: "2026-12-22T00:00:00.000Z",
    },
  ];

  const pendingQuestionsBySession: Record<string, PendingQuestion> = {
    "s-merged": {
      id: "call-m1",
      sessionId: "s-merged",
      prompt: "Select DB?",
      header: "Database",
      detail: "Primary store",
      multiSelect: true,
      options: [
        { key: "1", label: "PostgreSQL", detail: "ACID" },
        { key: "2", label: "SQLite", detail: "Local" },
      ],
      questions: multiQuestions,
      source: "dsh",
    },
    // Live question omits optional metadata -> must preserve server payload fields
    "s-fallback": {
      id: "call-f1",
      sessionId: "s-fallback",
      prompt: "Live prompt",
      options: [],
      source: "dsh",
    },
    // Live-only question with no server pending item
    "s-live-only": {
      id: "call-live-1",
      sessionId: "s-live-only",
      prompt: "Select modules",
      header: "Modules",
      detail: "Optional add-ons",
      multiSelect: true,
      options: [
        { key: "1", label: "Audit", detail: "Audit logs" },
        { key: "2", label: "Metrics", detail: "Prometheus" },
      ],
      questions: multiQuestions,
      source: "dsh",
    },
  };

  const merged = mergeBridgePendingInteractions({
    serverPending,
    sessions,
    pendingApprovalsBySession: {},
    pendingQuestionsBySession,
    sessionBindings: {},
    worksById: new Map(),
    hostId: "local",
  });

  const mergedItem = merged.find((i) => i.source.sessionId === "s-merged");
  assert.ok(mergedItem && mergedItem.payload.kind === "choice");
  assert.equal(mergedItem.payload.header, "Database");
  assert.equal(mergedItem.payload.detail, "Primary store");
  assert.equal(mergedItem.payload.multiSelect, true);
  assert.equal(mergedItem.payload.questions?.length, 2);
  assert.equal(mergedItem.payload.questions?.[1]?.multiSelect, true);

  const fallbackItem = merged.find((i) => i.source.sessionId === "s-fallback");
  assert.ok(fallbackItem && fallbackItem.payload.kind === "choice");
  assert.equal(fallbackItem.payload.header, "Server Header");
  assert.equal(fallbackItem.payload.detail, "Server Detail");
  assert.equal(fallbackItem.payload.multiSelect, true);
  assert.equal(fallbackItem.payload.questions?.length, 2);
  assert.equal(fallbackItem.payload.options?.[0]?.label, "Opt A");

  const liveOnlyItem = merged.find((i) => i.source.sessionId === "s-live-only");
  assert.ok(liveOnlyItem && liveOnlyItem.payload.kind === "choice");
  assert.equal(liveOnlyItem.payload.header, "Modules");
  assert.equal(liveOnlyItem.payload.detail, "Optional add-ons");
  assert.equal(liveOnlyItem.payload.multiSelect, true);
  assert.equal(liveOnlyItem.payload.questions?.length, 2);
});

test("AskUser 3-state orthogonal Option + Supplement interaction, single-select deselect, adaptive grid, and dynamic submit copy", () => {
  // 1. Single-select preserves custom when selecting, and deselects when clicking selected option again
  let draft = { selected: [] as readonly string[], custom: "Keep SQLite WAL enabled" };
  draft = applyQuestionOptionToggle(draft, "PostgreSQL", false);
  assert.deepEqual(draft, {
    selected: ["PostgreSQL"],
    custom: "Keep SQLite WAL enabled",
  });
  // Typing more custom text keeps selected option intact
  draft = applyQuestionCustomInput(draft, "Must run in Docker");
  assert.deepEqual(draft, {
    selected: ["PostgreSQL"],
    custom: "Must run in Docker",
  });
  // Clicking the already-selected single-select option toggles it OFF for custom-only mode
  draft = applyQuestionOptionToggle(draft, "PostgreSQL", false);
  assert.deepEqual(draft, {
    selected: [],
    custom: "Must run in Docker",
  });

  // 2. Multi-select toggles options orthogonally while preserving custom
  let multiDraft = { selected: ["ESLint"] as readonly string[], custom: "Strict rules" };
  multiDraft = applyQuestionOptionToggle(multiDraft, "Typecheck", true);
  assert.deepEqual(multiDraft, {
    selected: ["ESLint", "Typecheck"],
    custom: "Strict rules",
  });
  multiDraft = applyQuestionOptionToggle(multiDraft, "ESLint", true);
  assert.deepEqual(multiDraft, {
    selected: ["Typecheck"],
    custom: "Strict rules",
  });

  // 3. Dynamic submit copy across all 4 states
  assert.deepEqual(resolveQuestionSubmitCopy({ selected: [], custom: "" }, false), {
    label: "提交选择",
    canSubmit: false,
  });
  assert.deepEqual(
    resolveQuestionSubmitCopy({ selected: ["A"], custom: "" }, false),
    { label: "提交选择", canSubmit: true },
  );
  assert.deepEqual(
    resolveQuestionSubmitCopy({ selected: ["A", "B"], custom: "" }, true),
    { label: "提交选择 (2)", canSubmit: true },
  );
  assert.deepEqual(
    resolveQuestionSubmitCopy({ selected: ["A"], custom: "with TLS" }, false),
    { label: "提交选择与补充", canSubmit: true },
  );
  assert.deepEqual(
    resolveQuestionSubmitCopy({ selected: [], custom: "Use Redis instead" }, false),
    { label: "提交自定义回答", canSubmit: true },
  );

  // 4. Honest dynamic placeholder
  assert.match(resolveQuestionCustomPlaceholder(true, 1), /补充额外说明或约束/);
  assert.match(resolveQuestionCustomPlaceholder(true, 0), /不选上方方案，直接输入自定义回答/);
  assert.equal(resolveQuestionCustomPlaceholder(false, 0), "输入回答…");

  // 5. Adaptive single-column vs compact 2-column grid
  const shortDetailFree = [
    { key: "1", label: "是", detail: "" },
    { key: "2", label: "否", detail: "" },
  ];
  assert.equal(shouldUseSingleColumnQuestionOptions(shortDetailFree, 720), false);
  assert.equal(shouldUseSingleColumnQuestionOptions(shortDetailFree, 500), true);
  assert.equal(
    shouldUseSingleColumnQuestionOptions(
      [
        { key: "1", label: "Option A", detail: "Has description" },
        { key: "2", label: "Option B", detail: "" },
      ],
      720,
    ),
    true,
  );
  assert.equal(
    shouldUseSingleColumnQuestionOptions(
      [
        {
          key: "1",
          label: "A very long option title that exceeds twenty-six characters",
          detail: "",
        },
        { key: "2", label: "Short", detail: "" },
      ],
      720,
    ),
    true,
  );

  // 6. ACP choice submission bundle emits 3-state semantic answers & unambiguous summaryText
  const acpChoiceQ: PendingQuestion = {
    id: "acp-q-1",
    sessionId: "acp-1",
    prompt: "Pick deployment mode",
    mode: "choice",
    source: "acp",
    options: [
      { key: "1", label: "Canary", detail: "" },
      { key: "2", label: "Full", detail: "" },
    ],
  };
  const acpItems = resolveQuestionItems(acpChoiceQ);
  const bundleB = buildQuestionSubmissionBundle(acpChoiceQ, acpItems, {
    "acp-q-1": { selected: ["Canary"], custom: "10% traffic only" },
  });
  assert.equal(bundleB.answers[0]?.kind, "preset_with_supplement");
  assert.deepEqual(bundleB.answers[0]?.selected, ["Canary"]);
  assert.equal(bundleB.answers[0]?.custom, "10% traffic only");
  assert.match(bundleB.wireAnswer, /\[Selected Option\]: Canary/);
  assert.match(
    bundleB.wireAnswer,
    /\[Additional User Supplement \/ Constraint\]: 10% traffic only/,
  );

  const bundleC = buildQuestionSubmissionBundle(acpChoiceQ, acpItems, {
    "acp-q-1": { selected: [], custom: "Skip deploy for now" },
  });
  assert.equal(bundleC.answers[0]?.kind, "custom_only");
  assert.match(
    bundleC.wireAnswer,
    /\[Custom Answer — No Preset Option Selected\]: Skip deploy for now/,
  );
});

test("AskUserToolCard renders structured { selected, custom, answerKind } receipts and semantic fallback without brittle splitting", () => {
  // 1. Structured preset_with_supplement receipt (option label itself contains " · ")
  const structuredTool: ToolCallItem = {
    id: "tc-structured-1",
    name: "ask_user",
    toolKind: "ask_user",
    summary: "Pick plan",
    status: "done",
    durationMs: 420,
    viewPayload: {
      kind: "ask_user",
      questions: [
        {
          question: "Pick rollout plan?",
          options: ["Plan A · Fast", "Plan B · Safe"],
          selected: ["Plan A · Fast"],
          custom: "Also run smoke tests",
          answerKind: "preset_with_supplement",
          answer: "Plan A · Fast · Also run smoke tests",
        },
        {
          question: "Custom target?",
          options: ["AWS", "GCP"],
          custom: "Deploy on bare-metal NixOS",
          answerKind: "custom_only",
          answer: "Deploy on bare-metal NixOS",
        },
      ],
    },
  };
  const html = renderToStaticMarkup(
    React.createElement(AskUserToolCard, {
      tool: structuredTool,
      isExpanded: true,
      onToggle: () => {},
    }),
  );
  assert.match(html, /data-answer-kind="preset_with_supplement"/);
  assert.match(html, /data-answer-kind="custom_only"/);
  assert.match(html, /data-testid="tool-ask-user-selected-chips"/);
  assert.match(html, /Plan A · Fast/);
  assert.match(html, /补充说明/);
  assert.match(html, /Also run smoke tests/);
  assert.match(html, /自定义回答/);
  assert.match(html, /Deploy on bare-metal NixOS/);

  // 2. Semantic modelText fallback when structured selected/custom fields are absent
  const semanticFallbackTool: ToolCallItem = {
    id: "tc-semantic-2",
    name: "ask_user",
    toolKind: "ask_user",
    summary: "Semantic fallback",
    status: "done",
    durationMs: 210,
    viewPayload: {
      kind: "ask_user",
      questions: [
        {
          question: "Choose engine",
          options: ["DSH", "ACP"],
          answer:
            "[Selected Option]: ACP\n[Additional User Supplement / Constraint]: Use codex driver（请以所选选项为基础，同时结合并满足用户的补充说明）",
        },
      ],
    },
  };
  const fallbackHtml = renderToStaticMarkup(
    React.createElement(AskUserToolCard, {
      tool: semanticFallbackTool,
      isExpanded: true,
      onToggle: () => {},
    }),
  );
  assert.match(fallbackHtml, /data-answer-kind="preset_with_supplement"/);
  assert.match(fallbackHtml, /data-testid="tool-ask-user-selected-chips"/);
  assert.match(fallbackHtml, /补充说明/);
  assert.match(fallbackHtml, /Use codex driver/);
});

test("F1 regression: Control Room PendingEnvelopeCard JSON fallback & semantic prefixes preserve ACP acpFieldMap and DSH selections across states A/B/C", async () => {
  const {
    buildAcpElicitationChoiceContent,
    formatMultiQuestionSemanticPayload,
    tryExtractChoiceQuestionsFromElicitationSchema,
  } = await import("../renderer/bridge/ask-question-semantics.ts");

  // 1. Lifted ACP elicitation with synthetic "Other" + paired *_other field
  const extracted = tryExtractChoiceQuestionsFromElicitationSchema(
    {
      type: "object",
      properties: {
        env: {
          type: "string",
          title: "Target environment",
          enum: ["Staging", "Prod", "Other"],
        },
        env_other: {
          type: "string",
          title: "Additional constraints",
        },
      },
      required: ["env"],
    },
    "Choose deploy environment",
  );
  assert.ok(extracted);

  const liftedQuestion: PendingQuestion = {
    id: "elic-env-1",
    sessionId: "acp-agy-1",
    prompt: extracted.prompt,
    mode: "choice",
    source: "acp",
    options: extracted.options,
    questions: extracted.questions,
    acpFieldMap: extracted.acpFieldMap,
  };

  // State A (preset only) via JSON fallback without explicit answers array
  const stateAJson = JSON.stringify({
    answers: [{ id: "env", selected: ["Staging"] }],
    summary: "[Selected Option]: Staging",
  });
  const contentA = buildAcpElicitationChoiceContent({
    question: liftedQuestion,
    fallbackAnswerText: stateAJson,
  });
  assert.equal(contentA.env, "Staging");
  assert.equal(contentA.env_other, undefined);
  assert.equal(contentA.summary, "[Selected Option]: Staging");

  // State B (preset + supplement) via JSON fallback without explicit answers array
  const stateBJson = JSON.stringify({
    answers: [{ id: "env", selected: ["Staging"], custom: "Canary 10% first" }],
    summary:
      "[Selected Option]: Staging\n[Additional User Supplement / Constraint]: Canary 10% first",
  });
  const contentB = buildAcpElicitationChoiceContent({
    question: liftedQuestion,
    fallbackAnswerText: stateBJson,
  });
  assert.equal(contentB.env, "Staging");
  assert.equal(contentB.env_other, "Canary 10% first");
  assert.equal(String(contentB.summary).startsWith("{"), false);

  // State C (custom only) via explicit semantic.answers (as PendingEnvelopeCard now passes)
  const semanticC = formatMultiQuestionSemanticPayload(extracted.questions, {
    env: { selected: [], custom: "Deploy to local NixOS VM" },
  });
  const contentC = buildAcpElicitationChoiceContent({
    question: liftedQuestion,
    answers: semanticC.answers,
    fallbackAnswerText: JSON.stringify({
      answers: [{ id: "env", selected: [], custom: "Deploy to local NixOS VM" }],
      summary: semanticC.summaryText,
    }),
  });
  assert.equal(contentC.env, "Other");
  assert.equal(contentC.env_other, "Deploy to local NixOS VM");
  assert.match(String(contentC.summary), /Custom Answer/);

  // 2. DSH normalizeQuestionAnswer handles plain labels AND semantic-prefixed strings
  const qMeta = [{ id: "env", optionLabels: ["Staging", "Prod"] }];
  assert.deepEqual(normalizeQuestionAnswer("env", "Staging", qMeta), {
    answers: [{ id: "env", selected: ["Staging"] }],
  });
  assert.deepEqual(
    normalizeQuestionAnswer("env", "[Selected Option]: Staging", qMeta),
    {
      answers: [{ id: "env", selected: ["Staging"] }],
    },
  );
  assert.deepEqual(
    normalizeQuestionAnswer(
      "env",
      "[Selected Option]: Staging\n[Additional User Supplement / Constraint]: Canary 10%",
      qMeta,
    ),
    {
      answers: [{ id: "env", selected: ["Staging"], custom: "Canary 10%" }],
    },
  );
  assert.deepEqual(
    normalizeQuestionAnswer(
      "env",
      "[Custom Answer — No Preset Option Selected]: Bare metal",
      qMeta,
    ),
    {
      answers: [{ id: "env", selected: [], custom: "Bare metal" }],
    },
  );
});
