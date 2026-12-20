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

const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const {
  buildStructuredDiffLines,
  formatExplorationRollupLabel,
  formatSubagentProgressSubtitle,
  groupToolTimelineEntries,
  resolveToolRenderIntent,
} = await import("../renderer/components/ToolCallCards.tsx");
const { ToolTimeline } = await import(
  "../renderer/components/ToolTimeline.tsx"
);
const { AssistantBlocks } = await import(
  "../renderer/components/AssistantBlocks.tsx"
);
const {
  ReceiptCard,
  STREAM_CHORD_WINDOW_MS,
  createSessionJumplistState,
  createStreamFoldChordState,
  jumpSessionBack,
  jumpSessionForward,
  pushSessionJump,
  stepStreamFoldChord,
} = await import("../renderer/components/ConversationPane.tsx");

function wrapBridge(
  snapshot: DesktopSnapshot | null,
  child: React.ReactElement,
): React.ReactElement {
  return React.createElement(
    MetisBridgeContext.Provider,
    {
      value: {
        bridge: {} as never,
        snapshot,
        theme: "dark",
        setTheme: () => {},
      },
    },
    child,
  );
}

function makeSession(
  id: string,
  overrides: Partial<SessionItem> = {},
): SessionItem {
  return {
    id,
    title: `Session ${id}`,
    hostId: "local",
    hostName: "local",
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
      hostName: "local",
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
  sessions: SessionItem[],
  activeSessionId: string | null = sessions[0]?.id ?? null,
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
    mcpCatalogByNode: {},
    externalEnginesByNode: {},
    quotaByNodeSource: {},
    hosts: [],
    sessions,
    draftSession: null,
    activeSessionId,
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
  };
}

test("groupToolTimelineEntries groups consecutive read/search/fetch into rollups and splits on edits, execute, or errors", () => {
  const tools: ToolCallItem[] = [
    {
      id: "r1",
      name: "read_file",
      toolKind: "read",
      summary: "src/a.ts",
      status: "done",
      durationMs: 40,
    },
    {
      id: "r2",
      name: "read_file",
      toolKind: "read",
      summary: "src/b.ts",
      status: "done",
      durationMs: 60,
    },
    {
      id: "s1",
      name: "grep_search",
      toolKind: "search",
      summary: "findAuth",
      status: "done",
      durationMs: 80,
    },
    {
      id: "f1",
      name: "web_fetch",
      toolKind: "fetch",
      summary: "https://example.com/docs",
      status: "done",
      durationMs: 120,
    },
    {
      id: "e1",
      name: "edit_file",
      toolKind: "edit",
      summary: "src/a.ts",
      status: "done",
      durationMs: 90,
    },
    {
      id: "r3",
      name: "read_file",
      toolKind: "read",
      summary: "src/c.ts",
      status: "done",
      durationMs: 50,
    },
    {
      id: "r4",
      name: "read_file",
      toolKind: "read",
      summary: "src/missing.ts",
      status: "error",
      durationMs: 20,
    },
    {
      id: "s2",
      name: "grep",
      toolKind: "search",
      summary: "foo",
      status: "done",
      durationMs: 30,
    },
    {
      id: "s3",
      name: "glob",
      toolKind: "search",
      summary: "**/*.ts",
      status: "running",
      durationMs: 0,
    },
  ];

  const grouped = groupToolTimelineEntries(tools);
  assert.equal(grouped.length, 5);

  // 1. Consecutive read(2) + search(1) + fetch(1) -> 1 rollup
  assert.equal(grouped[0]?.kind, "exploration-rollup");
  if (grouped[0]?.kind === "exploration-rollup") {
    assert.deepEqual(grouped[0].counts, { read: 2, search: 1, fetch: 1 });
    assert.equal(grouped[0].totalDurationMs, 300);
    assert.equal(grouped[0].status, "done");
    assert.equal(
      formatExplorationRollupLabel(grouped[0].counts, false),
      "已探索 2 个文件、1 次搜索、1 次抓取",
    );
  }

  // 2. Edit splits cleanly as single diff card
  assert.equal(grouped[1]?.kind, "single");
  if (grouped[1]?.kind === "single") {
    assert.equal(grouped[1].intent, "diff");
    assert.equal(grouped[1].tool.id, "e1");
  }

  // 3. Single exploration before an error stays single (not a 1-item rollup)
  assert.equal(grouped[2]?.kind, "single");
  if (grouped[2]?.kind === "single") {
    assert.equal(grouped[2].intent, "exploration");
    assert.equal(grouped[2].tool.id, "r3");
  }

  // 4. Error read breaks rollup and renders standalone
  assert.equal(grouped[3]?.kind, "single");
  if (grouped[3]?.kind === "single") {
    assert.equal(grouped[3].tool.id, "r4");
    assert.equal(grouped[3].tool.status, "error");
  }

  // 5. Trailing consecutive search(2) with a running step -> running rollup
  assert.equal(grouped[4]?.kind, "exploration-rollup");
  if (grouped[4]?.kind === "exploration-rollup") {
    assert.deepEqual(grouped[4].counts, { read: 0, search: 2, fetch: 0 });
    assert.equal(grouped[4].status, "running");
    assert.equal(
      formatExplorationRollupLabel(grouped[4].counts, true),
      "正在探索 2 次搜索",
    );
  }
});

test("Render-Intent dispatch covers Diff, Terminal, MCP, Subagent Delegation Block, and Generic cards", () => {
  const parent = makeSession("parent-1", {
    subagentChildren: [
      {
        id: "sub-1",
        mode: "one-shot",
        label: "Runtime Investigator",
        name: "research",
      },
    ],
  });
  const child = makeSession("sub-1", {
    parentSessionId: "parent-1",
    origin: "subagent",
    subagentMode: "one-shot",
    subagentLabel: "Runtime Investigator",
    status: "running",
  });
  const snap = makeSnapshot([parent, child], "parent-1");

  const diffTool: ToolCallItem = {
    id: "t-diff",
    name: "edit_file",
    toolKind: "edit",
    summary: "Edit apps/desktop/renderer/App.tsx",
    status: "done",
    durationMs: 118,
    diff: {
      path: "apps/desktop/renderer/App.tsx",
      before: "const a = 1;\nconst b = 2;",
      after: "const a = 1;\nconst b = 3;\nconst c = 4;",
      added: 2,
      removed: 1,
    },
  };
  const termTool: ToolCallItem = {
    id: "t-term",
    name: "run_command",
    toolKind: "execute",
    command: "corepack pnpm test",
    summary: "corepack pnpm test",
    status: "error",
    exitCode: 1,
    durationMs: 420,
    outputPreview: "FAIL test/app.test.ts:12\nAssertionError",
  };
  const mcpTool: ToolCallItem = {
    id: "t-mcp",
    name: "mcp__github__list_issues",
    toolKind: "mcp",
    mcpServer: "github",
    mcpTool: "list_issues",
    summary: "open bugs",
    status: "done",
    durationMs: 210,
    inputPreview: '{"state":"open"}',
  };
  const subagentRunningTool: ToolCallItem = {
    id: "t-sub-run",
    name: "invoke_subagent",
    toolKind: "subagent",
    summary: "Inspect event normalization pipeline",
    status: "running",
    durationMs: 1800,
    delegatedChildSessionId: "sub-1",
    subagentProgress: {
      activeAction: "读取 runtime-events.ts",
      completedSteps: 5,
      runningSteps: 1,
      failedSteps: 0,
      totalSteps: 6,
      recentSteps: [
        {
          id: "st-1",
          name: "read_file",
          toolKind: "read",
          summary: "runtime-events.ts",
          status: "running",
        },
      ],
    },
  };
  const subagentDoneTool: ToolCallItem = {
    id: "t-sub-done",
    name: "invoke_subagent",
    toolKind: "subagent",
    summary: "Audit completed",
    status: "done",
    durationMs: 4200,
    subagentProgress: {
      completedSteps: 8,
      runningSteps: 0,
      failedSteps: 0,
      totalSteps: 8,
      recentSteps: [],
    },
  };
  const genericTool: ToolCallItem = {
    id: "t-gen",
    name: "manage_subagents",
    summary: "list active subagents",
    status: "done",
    durationMs: 15,
  };

  assert.equal(resolveToolRenderIntent(diffTool), "diff");
  assert.equal(resolveToolRenderIntent(termTool), "terminal");
  assert.equal(resolveToolRenderIntent(mcpTool), "mcp");
  assert.equal(resolveToolRenderIntent(subagentRunningTool), "subagent");
  assert.equal(resolveToolRenderIntent(genericTool), "generic");

  assert.equal(
    formatSubagentProgressSubtitle(subagentRunningTool, "running"),
    "正在执行: 读取 runtime-events.ts · 6 步",
  );
  assert.equal(
    formatSubagentProgressSubtitle(subagentDoneTool, "done"),
    "已完成 · 8 步",
  );

  // Structured before/after diff produces add/del/ctx lines cleanly
  const diffLines = buildStructuredDiffLines(diffTool.diff!);
  assert.ok(diffLines.some((l) => l.kind === "del" && l.text.includes("const b = 2;")));
  assert.ok(diffLines.some((l) => l.kind === "add" && l.text.includes("const b = 3;")));
  assert.ok(diffLines.some((l) => l.kind === "add" && l.text.includes("const c = 4;")));

  const html = renderToStaticMarkup(
    wrapBridge(
      snap,
      React.createElement(ToolTimeline, {
        tools: [
          diffTool,
          termTool,
          mcpTool,
          subagentRunningTool,
          genericTool,
        ],
        density: "detailed",
        onOpenFile: () => {},
        onSelectSession: () => {},
      }),
    ),
  );

  assert.ok(html.includes('data-testid="tool-card-diff"'));
  assert.ok(html.includes('data-testid="tool-diff-lines"'));
  assert.ok(html.includes("+2"));
  assert.ok(html.includes("-1"));
  assert.ok(html.includes('data-testid="tool-card-terminal"'));
  assert.ok(html.includes("exit 1"));
  assert.ok(!html.includes("tool-exit-pill"));
  assert.ok(html.includes('data-testid="tool-card-mcp"'));
  assert.ok(html.includes("github / "));
  assert.ok(html.includes("list_issues"));
  assert.ok(html.includes('data-testid="tool-card-subagent"'));
  assert.ok(html.includes("正在执行: 读取 runtime-events.ts · 6 步"));
  assert.ok(html.includes('data-testid="tool-subagent-drilldown"'));
  assert.ok(html.includes("进入子会话"));
  assert.ok(html.includes('data-testid="tool-subagent-peek"'));
  assert.ok(html.includes('data-testid="tool-card-generic"'));
});

test("AssistantBlocks renders anti-pill compact trace group & single exploration row cleanly", () => {
  const html = renderToStaticMarkup(
    wrapBridge(
      null,
      React.createElement(AssistantBlocks, {
        msg: {
          id: "m-1",
          seq: 1,
          role: "assistant",
          content: "完成分析。",
          timestamp: "12:00",
          blocks: [
            { kind: "reasoning", text: "检查配置与调用链", reasoningTokens: 320 },
            {
              kind: "tools",
              tools: [
                {
                  id: "r1",
                  name: "read_file",
                  toolKind: "read",
                  summary: "Read src/auth.ts",
                  status: "done",
                  durationMs: 120,
                  locations: [{ path: "src/auth.ts" }],
                },
              ],
            },
            { kind: "text", text: "完成分析。" },
          ],
        },
        density: "compact",
      }),
    ),
  );

  assert.ok(html.includes('data-testid="compact-trace-group"'));
  assert.ok(html.includes("思考过程"));
  assert.ok(html.includes("1 次调用"));
  assert.ok(!html.includes("trace-collapse-footer"));
  assert.ok(!html.includes("trace-item-footer"));
});

test("ReceiptCard renders mutation slash commands as editorial rules, query commands as left-rail logs, and omits .dock-stamp clutter", () => {
  const mutationHtml = renderToStaticMarkup(
    React.createElement(ReceiptCard, {
      receipt: {
        kind: "command",
        commandName: "compact",
        commandLine: "/compact",
        commandCategory: "mutation",
        title: "已压缩上下文",
        decision: "success",
        detail: "保留最近 6 轮对话摘要\n释放 42k tokens",
        hostLabel: "local-mac",
        cwd: "~/project/metis",
        status: "success",
      },
      timestamp: "10:30",
      density: "standard",
    }),
  );

  assert.ok(mutationHtml.includes('data-testid="command-receipt"'));
  assert.ok(mutationHtml.includes('data-command-category="mutation"'));
  assert.ok(mutationHtml.includes("receipt-editorial-rule"));
  assert.ok(mutationHtml.includes("/compact"));
  assert.ok(mutationHtml.includes("已压缩上下文"));
  assert.ok(!mutationHtml.includes("dock-stamp"));
  assert.ok(!mutationHtml.includes("receipt-card"));

  const queryHtml = renderToStaticMarkup(
    React.createElement(ReceiptCard, {
      receipt: {
        kind: "command",
        commandName: "status",
        commandLine: "/status",
        commandCategory: "query",
        decision: "success",
        detail: "模型: claude-sonnet-4 · 节点在线",
        hostLabel: "local-mac",
        cwd: "~/project/metis",
        status: "success",
      },
      timestamp: "10:31",
      density: "standard",
    }),
  );

  assert.ok(queryHtml.includes('data-testid="command-receipt"'));
  assert.ok(queryHtml.includes('data-command-category="query"'));
  assert.ok(queryHtml.includes("receipt-editorial-log"));
  assert.ok(queryHtml.includes("tone-command"));
  assert.ok(queryHtml.includes("/status"));
  assert.ok(queryHtml.includes("模型: claude-sonnet-4 · 节点在线"));
  assert.ok(!queryHtml.includes("dock-stamp"));
  assert.ok(!queryHtml.includes("receipt-card"));

  const approvalHtml = renderToStaticMarkup(
    React.createElement(ReceiptCard, {
      receipt: {
        kind: "approval",
        decision: "allow_session",
        detail: "pnpm test",
        hostLabel: "nix-home",
        cwd: "/srv/metis",
      },
      timestamp: "10:32",
      density: "standard",
    }),
  );

  assert.ok(approvalHtml.includes('data-testid="audit-receipt"'));
  assert.ok(approvalHtml.includes("receipt-editorial-log tone-allow"));
  assert.ok(approvalHtml.includes("本会话允许"));
  assert.ok(!approvalHtml.includes("dock-stamp"));
});

test("stream.css anti-pill & de-boxing contract: zero 999px capsules on tool/trace/reasoning/subagent selectors and Track 1A preserved", () => {
  const cssPath = fileURLToPath(
    new URL("../renderer/styles/stream.css", import.meta.url),
  );
  const css = readFileSync(cssPath, "utf8");

  const getRuleBodies = (selectorNeedle: string): string[] => {
    const blocks: string[] = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(css)) !== null) {
      const sel = m[1] ?? "";
      if (sel.includes(selectorNeedle)) {
        blocks.push(m[2] ?? "");
      }
    }
    return blocks;
  };

  for (const sel of [
    ".tool-compact-pill",
    ".trace-compact-bar",
    ".reasoning-pill",
    ".sys-ctx-pill",
    ".tool-subagent-link-btn",
  ]) {
    const bodies = getRuleBodies(sel);
    assert.ok(bodies.length > 0, `expected CSS rule for ${sel}`);
    const combined = bodies.join("\n");
    assert.ok(
      !combined.includes("999px"),
      `selector ${sel} must NOT use 999px pill radius`,
    );
  }

  // Exit pill removed, replaced by quiet inline danger text
  assert.equal(getRuleBodies(".tool-exit-pill").length, 0);
  assert.ok(getRuleBodies(".tool-exit-inline").length > 0);

  // Track 2B handoff: compaction toggle, notice code, and notice action button de-boxed
  const noticeCodeCss = getRuleBodies(".stream-notice-code").join("\n");
  assert.ok(noticeCodeCss.includes("border: none"));
  assert.ok(noticeCodeCss.includes("background: transparent"));

  const compactionToggleCss = getRuleBodies(".compaction-summary-toggle").join("\n");
  assert.ok(compactionToggleCss.includes("border: none"));
  assert.ok(compactionToggleCss.includes("background: transparent"));

  const noticeActionCss = getRuleBodies(".stream-notice-action-btn").join("\n");
  assert.ok(noticeActionCss.includes("border: none"));
  assert.ok(noticeActionCss.includes("background: transparent"));

  // Track 1A CJK typography & Mermaid blocks untouched
  assert.ok(css.includes("text-autospace: normal;"));
  assert.ok(css.includes(".md-mermaid-block"));
});

test("Stream keyboard helpers: z-chords (za / zM / zR within 400ms) and Ctrl-o / Ctrl-i session jumplist", () => {
  let chord = createStreamFoldChordState();

  // za within 400ms -> toggle-focused
  let res = stepStreamFoldChord(chord, "z", 1000);
  assert.equal(res.action, "pending");
  chord = res.state;
  res = stepStreamFoldChord(chord, "a", 1000 + STREAM_CHORD_WINDOW_MS);
  assert.equal(res.action, "toggle-focused");
  assert.equal(res.state.pending, null);

  // zM -> collapse-all
  res = stepStreamFoldChord(res.state, "z", 2000);
  res = stepStreamFoldChord(res.state, "M", 2150);
  assert.equal(res.action, "collapse-all");
  assert.equal(res.state.pending, null);

  // zR -> expand-all
  res = stepStreamFoldChord(res.state, "z", 3000);
  res = stepStreamFoldChord(res.state, "R", 3200);
  assert.equal(res.action, "expand-all");

  // Expired chord (> 400ms) does not fire
  res = stepStreamFoldChord(res.state, "z", 4000);
  res = stepStreamFoldChord(res.state, "a", 4000 + STREAM_CHORD_WINDOW_MS + 1);
  assert.equal(res.action, "none");
  assert.equal(res.state.pending, null);

  // Unrecognized follow-up clears pending
  res = stepStreamFoldChord(res.state, "z", 5000);
  res = stepStreamFoldChord(res.state, "x", 5050);
  assert.equal(res.action, "none");
  assert.equal(res.state.pending, null);

  // Session jumplist (Ctrl-o / Ctrl-i)
  let jl = createSessionJumplistState();
  assert.equal(jumpSessionBack(jl).targetSessionId, null);
  assert.equal(jumpSessionForward(jl).targetSessionId, null);

  // Self-hop is ignored
  jl = pushSessionJump(jl, { fromSessionId: "p1", toSessionId: "p1" });
  assert.equal(jl.entries.length, 0);

  // Drill into sub-1 then sub-2
  jl = pushSessionJump(jl, { fromSessionId: "p1", toSessionId: "sub-1" });
  jl = pushSessionJump(jl, { fromSessionId: "sub-1", toSessionId: "sub-2" });
  assert.deepEqual(jl.entries, ["p1", "sub-1", "sub-2"]);
  assert.equal(jl.cursor, 2);

  // Ctrl-o back to sub-1, then back to p1
  const back1 = jumpSessionBack(jl);
  assert.equal(back1.targetSessionId, "sub-1");
  const back2 = jumpSessionBack(back1.state);
  assert.equal(back2.targetSessionId, "p1");
  const back3 = jumpSessionBack(back2.state);
  assert.equal(back3.targetSessionId, null);

  // Ctrl-i forward to sub-1, then sub-2
  const fwd1 = jumpSessionForward(back2.state);
  assert.equal(fwd1.targetSessionId, "sub-1");
  const fwd2 = jumpSessionForward(fwd1.state);
  assert.equal(fwd2.targetSessionId, "sub-2");
  assert.equal(jumpSessionForward(fwd2.state).targetSessionId, null);

  // Drilling into a new branch from p1 truncates stale forward history
  const branched = pushSessionJump(back2.state, {
    fromSessionId: "p1",
    toSessionId: "sub-3",
  });
  assert.deepEqual(branched.entries, ["p1", "sub-3"]);
  assert.equal(branched.cursor, 1);
  assert.equal(jumpSessionForward(branched).targetSessionId, null);
  assert.equal(jumpSessionBack(branched).targetSessionId, "p1");
});
