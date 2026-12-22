import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { formatDurationMs } from "@metis/client-core/presentation";
import type {
  DesktopSnapshot,
  HostNode,
  MessageItem,
  RendererBridge,
  SessionItem,
  ToolCallItem,
  WorkBridgeResponse,
} from "../renderer/bridge/types.ts";
import type { ElectronDesktopApi } from "../renderer/bridge/electron-ipc-types.ts";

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
          // Fall through.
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

const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const { createElectronBridge } = await import(
  "../renderer/bridge/electron-bridge.ts"
);
const {
  deriveDesktopSubagentPresentation,
  projectSubagentStepsFromChildMessages,
} = await import("../renderer/bridge/subagent-presentation.ts");
const { computeLiveElapsedMs } = await import(
  "../renderer/components/useLiveElapsedMs.ts"
);
const {
  SubagentInstrumentBar,
  computeSubagentElapsedMs,
  resolveSubagentStatusMeta,
} = await import("../renderer/components/SubagentInstrumentBar.tsx");
const {
  formatSubagentDuration,
  isSubagentErrorStatus,
} = await import("../renderer/components/sidebar-subagent-utils.ts");
const { SidebarRow } = await import("../renderer/components/SidebarRow.tsx");
const {
  SubagentDelegationBlock,
  extractSubagentPresentation,
  formatSubagentProgressSubtitle,
  matchSubagentChildForTool,
} = await import("../renderer/components/ToolCallCards.tsx");
const { BridgeControlRoom } = await import(
  "../renderer/components/BridgeControlRoom.tsx"
);

function makeHost(id = "local"): HostNode {
  return {
    id,
    name: "本机",
    isLocal: true,
    status: "online",
    endpoint: "http://127.0.0.1:4100",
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
    cwd: "/work/metis",
    branch: "main",
    status: "idle",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    telemetry: {
      hostName: "本机",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: "0",
    },
    ...overrides,
  };
}

function makeSnapshot(
  overrides: Partial<DesktopSnapshot> = {},
): DesktopSnapshot {
  return {
    fixture: "normal",
    isLiveMode: true,
    zoomFactor: 1,
    themePreference: "light",
    defaultDensity: "standard",
    hiddenHostIds: [],
    effortByModel: {},
    modelCatalogByNode: {},
    providersByNode: {},
    mcpServersByNode: {},
    mcpCatalogByNode: {},
    externalEnginesByNode: {},
    quotaByNodeSource: {},
    hosts: [makeHost()],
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

function makeBridgeData(): WorkBridgeResponse {
  return {
    nodeId: "local",
    generatedAtMs: 1_700_000_000_000,
    telemetry: {
      runningSessions: 0,
      runningSubagents: 0,
      pendingCount: 0,
      autoCompletedRecentCount: 0,
      activeWorkspacesCount: 1,
    },
    pendingInteractions: [],
    connectedClusters: [],
    standaloneWorks: [],
    recentAutonomousFeed: [],
    installedPacks: [],
    sessionBindings: {},
    coordinatorSessions: {},
  };
}

const noopDrag = {
  onStart: () => {},
  onOver: () => {},
  onLeave: () => {},
  onDrop: () => {},
  onEnd: () => {},
};

test("cross-view parity: identical tone, label, isActive, and elapsedMs across Sidebar, Parent Card, Instrument Bar, and Control Room", () => {
  const NOW = 1_700_000_020_000;
  const parent = makeSession("parent-1", {
    title: "Refactor runtime",
    status: "running",
  });

  const fixtures: ReadonlyArray<{
    readonly name: string;
    readonly session: SessionItem;
    readonly expectedTone: "running" | "waiting" | "done" | "error" | "stopped";
    readonly expectedLabel: string;
    readonly expectedActive: boolean;
    readonly expectedElapsedMs: number;
    readonly expectedFormatted: string;
  }> = [
    {
      name: "running",
      session: makeSession("sub-run", {
        origin: "subagent",
        parentSessionId: "parent-1",
        subagentLabel: "Codebase Scanner",
        status: "running",
        hostState: "running",
        subagentTiming: {
          settledMs: 5_000,
          active: { since: 1_700_000_010_000, through: 1_700_000_014_000 },
          lastTurnCompleted: false,
        },
      }),
      expectedTone: "running",
      expectedLabel: "运行中",
      expectedActive: true,
      expectedElapsedMs: 15_000,
      expectedFormatted: "15s",
    },
    {
      name: "approval",
      session: makeSession("sub-approval", {
        origin: "subagent",
        parentSessionId: "parent-1",
        subagentLabel: "Patch Applier",
        status: "approval",
        hostState: "approval",
        subagentTiming: {
          settledMs: 3_000,
          active: { since: 1_700_000_015_000, through: 1_700_000_018_000 },
        },
      }),
      expectedTone: "waiting",
      expectedLabel: "等待处理",
      expectedActive: true,
      expectedElapsedMs: 8_000,
      expectedFormatted: "8s",
    },
    {
      name: "question",
      session: makeSession("sub-question", {
        origin: "subagent",
        parentSessionId: "parent-1",
        subagentLabel: "Design Clarifier",
        status: "question",
        hostState: "question",
        subagentTiming: {
          settledMs: 2_000,
          active: { since: 1_700_000_016_000, through: 1_700_000_019_000 },
        },
      }),
      expectedTone: "waiting",
      expectedLabel: "等待处理",
      expectedActive: true,
      expectedElapsedMs: 6_000,
      expectedFormatted: "6s",
    },
    {
      name: "idle done",
      session: makeSession("sub-done", {
        origin: "subagent",
        parentSessionId: "parent-1",
        subagentLabel: "Test Runner",
        status: "idle",
        hostState: "idle",
        subagentTiming: {
          settledMs: 74_000,
          lastTurnCompleted: true,
        },
      }),
      expectedTone: "done",
      expectedLabel: "已完成",
      expectedActive: false,
      expectedElapsedMs: 74_000,
      expectedFormatted: "1m 14s",
    },
    {
      name: "hostState error",
      session: makeSession("sub-err", {
        origin: "subagent",
        parentSessionId: "parent-1",
        subagentLabel: "Migration Worker",
        status: "idle",
        hostState: "error",
        lastTurnError: "Tool execution timed out",
        subagentTiming: {
          settledMs: 12_000,
          lastTurnCompleted: false,
        },
      }),
      expectedTone: "error",
      expectedLabel: "出错",
      expectedActive: false,
      expectedElapsedMs: 12_000,
      expectedFormatted: "12s",
    },
    {
      name: "archived stopped",
      session: makeSession("sub-archived", {
        origin: "subagent",
        parentSessionId: "parent-1",
        subagentLabel: "Archived Worker",
        status: "archived",
        hostState: "archived",
        archived: true,
        subagentTiming: {
          settledMs: 9_000,
          lastTurnCompleted: false,
        },
      }),
      expectedTone: "stopped",
      expectedLabel: "已停止",
      expectedActive: false,
      expectedElapsedMs: 9_000,
      expectedFormatted: "9s",
    },
  ];

  for (const fx of fixtures) {
    // 1. Canonical SSOT
    const canonical = deriveDesktopSubagentPresentation({
      session: fx.session,
      nowMs: NOW,
    });
    assert.equal(canonical.tone, fx.expectedTone, `${fx.name}: tone`);
    assert.equal(canonical.label, fx.expectedLabel, `${fx.name}: label`);
    assert.equal(canonical.isActive, fx.expectedActive, `${fx.name}: isActive`);
    assert.equal(canonical.elapsedMs, fx.expectedElapsedMs, `${fx.name}: elapsedMs`);

    // 2. Unified live timer math matches canonical elapsedMs 1:1
    const timerElapsed = computeLiveElapsedMs({
      active: canonical.isActive,
      startedAtMs: canonical.startedAtMs,
      settledMs: canonical.isActive
        ? canonical.settledBaseMs
        : canonical.elapsedMs,
      minElapsedMs: canonical.minElapsedMs,
      nowMs: NOW,
    });
    assert.equal(timerElapsed, fx.expectedElapsedMs, `${fx.name}: timer parity`);
    assert.equal(
      formatDurationMs(timerElapsed, {
        variant: "compact",
        live: canonical.isActive,
      }),
      fx.expectedFormatted,
      `${fx.name}: formatted duration`,
    );

    // 3. Subagent Instrument Bar parity
    const barMeta = resolveSubagentStatusMeta(fx.session);
    assert.equal(barMeta.tone, fx.expectedTone, `${fx.name}: bar tone`);
    assert.equal(barMeta.label, fx.expectedLabel, `${fx.name}: bar label`);
    assert.equal(
      computeSubagentElapsedMs(fx.session, NOW),
      fx.expectedElapsedMs,
      `${fx.name}: bar elapsedMs`,
    );
    const barHtml = renderToStaticMarkup(
      React.createElement(SubagentInstrumentBar, {
        session: fx.session,
        parentSessionTitle: parent.title,
        now: () => NOW,
      }),
    );
    assert.ok(
      barHtml.includes(`data-subagent-tone="${fx.expectedTone}"`),
      `${fx.name}: bar html tone`,
    );
    assert.ok(
      barHtml.includes(fx.expectedLabel),
      `${fx.name}: bar html label`,
    );
    assert.ok(
      barHtml.includes(fx.expectedFormatted),
      `${fx.name}: bar html elapsed`,
    );

    // 4. Parent Card parity (even with stale tool metadata!)
    const delegationTool: ToolCallItem = {
      id: `tc-${fx.session.id}`,
      name: "invoke_subagent",
      summary: fx.session.subagentLabel ?? "Subagent",
      status: fx.expectedActive ? "running" : "done",
      durationMs: 0,
      delegatedChildSessionId: fx.session.id,
    };
    const matched = matchSubagentChildForTool(delegationTool, parent, [
      parent,
      fx.session,
    ]);
    assert.ok(matched, `${fx.name}: matched subagent`);
    assert.equal(matched.session?.id, fx.session.id);

    const cardPres = extractSubagentPresentation(delegationTool, matched, {
      nowMs: NOW,
    });
    assert.equal(cardPres.presentation.tone, fx.expectedTone, `${fx.name}: card tone`);
    assert.equal(cardPres.presentation.label, fx.expectedLabel, `${fx.name}: card label`);
    assert.equal(cardPres.presentation.isActive, fx.expectedActive, `${fx.name}: card isActive`);
    assert.equal(cardPres.presentation.elapsedMs, fx.expectedElapsedMs, `${fx.name}: card elapsedMs`);

    const cardHtml = renderToStaticMarkup(
      React.createElement(SubagentDelegationBlock, {
        tool: delegationTool,
        matchedSubagent: matched,
        isExpanded: false,
        onToggle: () => {},
        now: () => NOW,
      }),
    );
    assert.ok(
      cardHtml.includes(`data-subagent-tone="${fx.expectedTone}"`),
      `${fx.name}: card html tone`,
    );
    assert.ok(cardHtml.includes(fx.expectedLabel), `${fx.name}: card html label`);
    assert.ok(
      cardHtml.includes(fx.expectedFormatted),
      `${fx.name}: card html elapsed`,
    );

    // 5. Sidebar parity
    assert.equal(
      isSubagentErrorStatus(fx.session),
      fx.expectedTone === "error",
      `${fx.name}: sidebar error status`,
    );
    assert.equal(
      formatSubagentDuration(fx.session, NOW),
      fx.expectedFormatted,
      `${fx.name}: sidebar duration`,
    );
    const rowHtml = renderToStaticMarkup(
      React.createElement(SidebarRow, {
        session: fx.session,
        active: false,
        groupBy: "project",
        subagentDepth: 1,
        isSubagentError: isSubagentErrorStatus(fx.session),
        isRenaming: false,
        draggable: false,
        isDragOver: false,
        liveNowMs: NOW,
        onSelect: () => {},
        onRequestArchive: () => {},
        onRestore: () => {},
        onStartRename: () => {},
        onCommitRename: () => {},
        onCancelRename: () => {},
        onOpenContextMenu: () => {},
        onShowPeek: () => {},
        onHidePeek: () => {},
        drag: noopDrag,
      }),
    );
    if (fx.expectedTone === "waiting") {
      assert.ok(rowHtml.includes("dot-approval"), `${fx.name}: sidebar waiting dot`);
    } else if (fx.expectedTone === "running") {
      assert.ok(rowHtml.includes("dot-working"), `${fx.name}: sidebar running dot`);
      assert.ok(rowHtml.includes(fx.expectedFormatted), `${fx.name}: sidebar running elapsed`);
    } else if (fx.expectedTone === "error") {
      assert.ok(rowHtml.includes("dot-error"), `${fx.name}: sidebar error dot`);
    } else {
      assert.ok(rowHtml.includes(fx.expectedFormatted), `${fx.name}: sidebar settled elapsed`);
    }
  }

  // 6. Control Room counts approval & question subagents as active (not only running!)
  const snap = makeSnapshot({
    sessions: [parent, ...fixtures.map((f) => f.session)],
  });
  const controlRoomHtml = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(
        MetisBridgeContext.Provider,
        {
          value: {
            bridge: {} as RendererBridge,
            snapshot: snap,
            theme: "light",
            setTheme: () => {},
          },
        },
        React.createElement(BridgeControlRoom, {
          snapshot: snap,
          nodeId: "local",
          host: makeHost(),
          hosts: [makeHost()],
          bridgeData: makeBridgeData(),
          works: [],
          sessions: snap.sessions,
          messagesBySession: {},
          pendingApprovalsBySession: {},
          pendingQuestionsBySession: {},
          refreshing: false,
          busyWorkId: null,
          banner: null,
          onDismissBanner: () => {},
          onSelectHost: () => {},
          onRefresh: () => {},
          onSelectWork: () => {},
          onOpenPacks: () => {},
          onQuickCreate: async () => {},
          onResolveWorkPending: async () => {},
          onResolveApproval: async () => {},
          onAnswerQuestion: async () => {},
          onRespondElicitation: async () => {},
        }),
      ),
    ),
  );
  // 1 active parent + 3 active subagents (running + approval + question)
  assert.ok(
    controlRoomHtml.includes("1 对话 · 3 子代理"),
    `Expected Control Room to count running + approval + question subagents, got: ${controlRoomHtml.slice(0, 600)}`,
  );
});

test("projectSubagentStepsFromChildMessages extracts full deduplicated child steps, counts, activeAction, and finalSummary", () => {
  const runningMessages: MessageItem[] = [
    {
      id: "m-user",
      seq: 1,
      role: "user",
      content: "Audit and patch subagent presentation",
      timestamp: "10:00",
    },
    {
      id: "m-a1",
      seq: 2,
      role: "assistant",
      content: "",
      timestamp: "10:00",
      blocks: [
        {
          kind: "tools",
          tools: [
            {
              id: "step-1",
              name: "read_file",
              summary: "apps/desktop/renderer/bridge/types.ts",
              brief: "读取类型定义",
              status: "done",
              durationMs: 120,
              startedAtMs: 1_700_000_001_000,
              locations: [{ path: "apps/desktop/renderer/bridge/types.ts", line: 1 }],
              viewPayload: {
                kind: "read",
                path: "apps/desktop/renderer/bridge/types.ts",
                content: "export interface SessionItem {}",
                startLine: 1,
              },
            },
            {
              id: "step-2",
              name: "run_command",
              summary: "pnpm test",
              brief: "执行测试套件",
              command: "pnpm --filter @metis/desktop test",
              status: "error",
              durationMs: 2400,
              outputTail: "AssertionError: mismatch",
            },
          ],
        },
      ],
      // Duplicate step-1 in flat toolCalls must be deduplicated while preserving rich fields
      toolCalls: [
        {
          id: "step-1",
          name: "read_file",
          summary: "apps/desktop/renderer/bridge/types.ts",
          status: "done",
          durationMs: 120,
        },
      ],
    },
    {
      id: "m-a2",
      seq: 3,
      role: "assistant",
      content: "",
      streaming: true,
      timestamp: "10:01",
      blocks: [
        {
          kind: "tools",
          tools: [
            {
              id: "step-3",
              name: "edit_file",
              summary: "ToolCallCards.tsx",
              brief: "对齐子代理外卡步骤视图",
              status: "running",
              durationMs: 0,
              startedAtMs: 1_700_000_005_000,
              diff: {
                path: "apps/desktop/renderer/components/ToolCallCards.tsx",
                before: "old",
                after: "new",
              },
            },
          ],
        },
      ],
    },
  ];

  const projectedRunning = projectSubagentStepsFromChildMessages(runningMessages);
  assert.equal(projectedRunning.totalSteps, 3);
  assert.equal(projectedRunning.completedSteps, 1);
  assert.equal(projectedRunning.errorSteps, 1);
  assert.equal(projectedRunning.runningSteps, 1);
  assert.equal(projectedRunning.activeAction, "对齐子代理外卡步骤视图");
  assert.equal(projectedRunning.finalSummary, undefined);
  assert.equal(projectedRunning.hasStreamingMessage, true);

  // Full ToolCallItem fields preserved 1:1
  assert.equal(projectedRunning.steps[0]?.brief, "读取类型定义");
  assert.equal(projectedRunning.steps[0]?.viewPayload?.kind, "read");
  assert.equal(projectedRunning.steps[1]?.command, "pnpm --filter @metis/desktop test");
  assert.equal(projectedRunning.steps[1]?.outputTail, "AssertionError: mismatch");
  assert.equal(projectedRunning.steps[2]?.diff?.path, "apps/desktop/renderer/components/ToolCallCards.tsx");
  assert.equal(projectedRunning.steps[2]?.startedAtMs, 1_700_000_005_000);

  // When streaming reasoning exists with no running tool, activeAction surfaces thinking cue
  const thinkingOnly: MessageItem[] = [
    {
      id: "m-think",
      seq: 1,
      role: "assistant",
      content: "",
      streaming: true,
      timestamp: "10:02",
      blocks: [
        {
          kind: "reasoning",
          text: "First check bridge.\n- Inspecting electron-bridge hydration path",
        },
      ],
    },
  ];
  const projectedThinking = projectSubagentStepsFromChildMessages(thinkingOnly);
  assert.equal(
    projectedThinking.activeAction,
    "Inspecting electron-bridge hydration path",
  );
  assert.equal(projectedThinking.finalSummary, undefined);

  // Settled child messages expose finalSummary and render 1:1 inside SubagentDelegationBlock
  const settledMessages: MessageItem[] = [
    ...runningMessages.slice(0, 2),
    {
      id: "m-a2-done",
      seq: 3,
      role: "assistant",
      content: "",
      streaming: false,
      timestamp: "10:02",
      blocks: [
        {
          kind: "tools",
          tools: [
            {
              id: "step-3",
              name: "edit_file",
              summary: "ToolCallCards.tsx",
              brief: "对齐子代理外卡步骤视图",
              status: "done",
              durationMs: 420,
            },
          ],
        },
        {
          kind: "text",
          text: "已完成所有子代理视图对齐，外卡步骤与子会话完全一致。",
        },
      ],
    },
  ];
  const projectedSettled = projectSubagentStepsFromChildMessages(settledMessages);
  assert.equal(projectedSettled.totalSteps, 3);
  assert.equal(projectedSettled.completedSteps, 2);
  assert.equal(projectedSettled.errorSteps, 1);
  assert.equal(projectedSettled.runningSteps, 0);
  assert.equal(projectedSettled.activeAction, undefined);
  assert.equal(
    projectedSettled.finalSummary,
    "已完成所有子代理视图对齐，外卡步骤与子会话完全一致。",
  );

  // Expanded SubagentDelegationBlock renders projected child steps & final summary over stale tool progress
  const childSession = makeSession("child-1", {
    origin: "subagent",
    parentSessionId: "parent-1",
    subagentLabel: "Alignment Worker",
    status: "idle",
    hostState: "idle",
    subagentTiming: { settledMs: 14_000, lastTurnCompleted: true },
  });
  const parentTool: ToolCallItem = {
    id: "tc-delegate",
    name: "invoke_subagent",
    summary: "Alignment Worker",
    status: "done",
    durationMs: 14_000,
    delegatedChildSessionId: "child-1",
    subagentProgress: {
      completedSteps: 1,
      runningSteps: 0,
      failedSteps: 0,
      totalSteps: 1,
      recentSteps: [
        {
          id: "stale-step",
          name: "stale_tool",
          toolKind: "other",
          summary: "Stale fallback step",
          status: "done",
        },
      ],
    },
  };
  const expandedHtml = renderToStaticMarkup(
    React.createElement(SubagentDelegationBlock, {
      tool: parentTool,
      matchedSubagent: {
        id: "child-1",
        label: "Alignment Worker",
        status: "idle",
        session: childSession,
      },
      childMessages: settledMessages,
      isExpanded: true,
      onToggle: () => {},
      onOpenSubagentSession: () => {},
    }),
  );
  assert.ok(expandedHtml.includes("读取类型定义"));
  assert.ok(expandedHtml.includes("执行测试套件"));
  assert.ok(expandedHtml.includes("对齐子代理外卡步骤视图"));
  assert.ok(expandedHtml.includes("已完成所有子代理视图对齐"));
  assert.ok(expandedHtml.includes("3 步"));
  assert.equal(expandedHtml.includes("Stale fallback step"), false);
});

test("stale tool.status === 'running' or stale subagentProgress.runningSteps > 0 never overrides settled authoritative child session", () => {
  const NOW = 1_700_000_050_000;
  const staleRunningTool: ToolCallItem = {
    id: "tc-stale",
    name: "invoke_subagent",
    summary: "Code Reviewer",
    status: "running",
    durationMs: 0,
    startedAtMs: NOW - 30_000,
    delegatedChildSessionId: "child-settled",
    subagentProgress: {
      activeAction: "stale step",
      completedSteps: 2,
      runningSteps: 1,
      failedSteps: 0,
      totalSteps: 3,
      recentSteps: [],
    },
  };

  // Settled idle child session -> must render as 'done', NOT 'running'
  const idleChild = makeSession("child-settled", {
    origin: "subagent",
    parentSessionId: "parent-1",
    subagentLabel: "Code Reviewer",
    status: "idle",
    hostState: "idle",
    subagentTiming: { settledMs: 11_000, lastTurnCompleted: true },
  });
  const idlePres = extractSubagentPresentation(staleRunningTool, {
    id: idleChild.id,
    label: idleChild.subagentLabel,
    status: idleChild.status,
    session: idleChild,
  }, { nowMs: NOW });
  assert.equal(idlePres.presentation.tone, "done");
  assert.equal(idlePres.presentation.isActive, false);
  assert.equal(idlePres.effectiveStatus, "done");
  assert.equal(idlePres.presentation.elapsedMs, 11_000);
  assert.equal(
    formatSubagentProgressSubtitle(staleRunningTool, idlePres.presentation.tone),
    "已完成 · 3 步",
  );

  // Settled error child session -> must render as 'error', NOT 'running'
  const errorChild = makeSession("child-settled", {
    origin: "subagent",
    parentSessionId: "parent-1",
    subagentLabel: "Code Reviewer",
    status: "idle",
    hostState: "error",
    lastTurnError: "Permission denied",
    subagentTiming: { settledMs: 6_000, lastTurnCompleted: false },
  });
  const errPres = extractSubagentPresentation(staleRunningTool, {
    id: errorChild.id,
    label: errorChild.subagentLabel,
    status: errorChild.status,
    session: errorChild,
  }, { nowMs: NOW });
  assert.equal(errPres.presentation.tone, "error");
  assert.equal(errPres.presentation.isActive, false);
  assert.equal(errPres.effectiveStatus, "error");
  assert.equal(errPres.presentation.elapsedMs, 6_000);

  // Authoritative waiting child session -> must reflect 'waiting' accurately
  const waitingChild = makeSession("child-settled", {
    origin: "subagent",
    parentSessionId: "parent-1",
    subagentLabel: "Code Reviewer",
    status: "approval",
    hostState: "approval",
    subagentTiming: {
      settledMs: 2_000,
      active: { since: NOW - 4_000, through: NOW - 1_000 },
    },
  });
  const waitPres = extractSubagentPresentation(staleRunningTool, {
    id: waitingChild.id,
    label: waitingChild.subagentLabel,
    status: waitingChild.status,
    session: waitingChild,
  }, { nowMs: NOW });
  assert.equal(waitPres.presentation.tone, "waiting");
  assert.equal(waitPres.presentation.isActive, true);
  assert.equal(waitPres.presentation.waitingKind, "approval");
  assert.equal(waitPres.presentation.elapsedMs, 6_000);
});

test("ensureSessionMessagesLoaded deduplicates background child hydration without changing activeSessionId", async () => {
  let historyCalls = 0;
  let acpEventCalls = 0;
  let resolveHistory!: (value: { ok: true; data: unknown }) => void;
  const historyDeferred = new Promise<{ ok: true; data: unknown }>((resolve) => {
    resolveHistory = resolve;
  });

  const api: ElectronDesktopApi = {
    workbench: {
      snapshot: async () => ({
        ok: true,
        data: {
          deviceId: "dev-1",
          publicKeyPem: "pk",
          hubConnected: false,
          nodes: [
            {
              id: "local",
              name: "本机",
              kind: "local-private",
              status: "online",
            },
          ],
        },
      }),
    },
    config: { get: async () => ({ ok: true, data: {} }) },
    view: { getZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }) },
    workspaces: {
      list: async () => ({
        ok: true,
        data: {
          items: [{ workspaceId: "ws-1", title: "metis", path: "/work/metis" }],
        },
      }),
    },
    models: { list: async () => ({ ok: true, data: { groups: [] } }) },
    runtime: {
      sessions: async () => ({
        ok: true,
        data: {
          sessions: [
            {
              sessionId: "parent-1",
              protocol: "dsh",
              engineId: "dsh",
              title: "Parent Session",
              cwd: "/work/metis",
              state: "idle",
            },
            {
              sessionId: "child-1",
              protocol: "dsh",
              engineId: "dsh",
              title: "Child Worker",
              cwd: "/work/metis",
              state: "idle",
              origin: "subagent",
              parentSessionId: "parent-1",
              subagentMode: "one-shot",
            },
            {
              sessionId: "acp-agy-child-2",
              protocol: "acp",
              engineId: "acp:agy",
              title: "ACP Child Worker",
              cwd: "/work/metis",
              state: "idle",
              origin: "subagent",
              parentSessionId: "parent-1",
              subagentMode: "one-shot",
            },
          ],
        },
      }),
      sessionEvents: async (req: { sessionId: string }) => {
        if (req.sessionId === "acp-agy-child-2") {
          acpEventCalls += 1;
          return {
            ok: true,
            data: {
              sessionId: req.sessionId,
              protocol: "acp",
              events: [
                {
                  seq: 1,
                  sessionId: req.sessionId,
                  protocol: "acp",
                  timestampMs: 1_700_000_000_000,
                  kind: "assistant_delta",
                  text: "ACP 子代理执行完毕。",
                },
                {
                  seq: 2,
                  sessionId: req.sessionId,
                  protocol: "acp",
                  timestampMs: 1_700_000_001_000,
                  kind: "turn_complete",
                  stopReason: "end_turn",
                },
              ],
              lastSeq: 2,
              hasMore: false,
              state: "idle",
            },
          };
        }
        return {
          ok: true,
          data: {
            sessionId: req.sessionId,
            protocol: "acp",
            events: [],
            lastSeq: 0,
            hasMore: false,
            state: "idle",
          },
        };
      },
    },
    sessions: {
      follow: async () => ({ ok: true, data: {} }),
      unfollow: async () => ({ ok: true, data: {} }),
    },
    chat: {
      history: async (req: { sessionId: string }) => {
        if (req.sessionId === "child-1") {
          historyCalls += 1;
          return historyDeferred;
        }
        return { ok: true, data: { records: [] } };
      },
    },
  } as unknown as ElectronDesktopApi;

  const bridge = createElectronBridge(api, { prefetch: { enabled: false } });
  await bridge.refreshLiveState();
  await bridge.selectSession("parent-1");

  const beforeSnap = await bridge.getSnapshot();
  assert.equal(beforeSnap.activeSessionId, "parent-1");
  assert.equal(beforeSnap.messagesBySession["child-1"]?.length ?? 0, 0);

  // Concurrent calls deduplicate into a single DSH IPC fetch
  const p1 = bridge.ensureSessionMessagesLoaded!("child-1");
  const p2 = bridge.ensureSessionMessagesLoaded!("child-1");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(historyCalls, 1);

  resolveHistory({
    ok: true,
    data: {
      asOfSeq: 2,
      records: [
        {
          seq: 1,
          time: 1_700_000_000_000,
          event: { type: "user/message", data: { content: "Inspect files" } },
        },
        {
          seq: 2,
          time: 1_700_000_001_000,
          event: {
            type: "assistant/message",
            data: { content: "检查完成，无异常。" },
          },
        },
      ],
    },
  });
  await Promise.all([p1, p2]);

  // Also test ACP background hydration without switching activeSessionId
  await Promise.all([
    bridge.ensureSessionMessagesLoaded!("acp-agy-child-2"),
    bridge.ensureSessionMessagesLoaded!("acp-agy-child-2"),
  ]);
  assert.equal(acpEventCalls, 1);

  const afterSnap = await bridge.getSnapshot();
  // Active session stays strictly on parent-1!
  assert.equal(afterSnap.activeSessionId, "parent-1");
  assert.equal(afterSnap.messagesBySession["child-1"]?.length, 2);
  assert.ok((afterSnap.messagesBySession["acp-agy-child-2"]?.length ?? 0) >= 1);

  // Subsequent calls are no-ops once populated
  await bridge.ensureSessionMessagesLoaded!("child-1");
  await bridge.ensureSessionMessagesLoaded!("acp-agy-child-2");
  assert.equal(historyCalls, 1);
  assert.equal(acpEventCalls, 1);
});
