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

const { parseAnsiText, stripAnsiText } = await import(
  "../renderer/components/ansi-parser.ts"
);
const { preloadLanguage } = await import(
  "../renderer/components/code-surface/lezer-highlighter.ts"
);
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const {
  ExplorationRollupRow,
  buildDualGutterDiffRows,
  groupToolTimelineEntries,
  resolveToolDisplayKind,
  resolveToolEffectiveKind,
  resolveToolRenderIntent,
  shouldAutoExpandStreamingTool,
} = await import("../renderer/components/ToolCallCards.tsx");
const { ToolTimeline } = await import(
  "../renderer/components/ToolTimeline.tsx"
);
const { AssistantBlocks } = await import(
  "../renderer/components/AssistantBlocks.tsx"
);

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

test("parseAnsiText parses 16-color, 256-color, 24-bit TrueColor, attributes, resets, CR overwrites, and strips unsafe OSC/CSI", () => {
  // 1. Standard 16 colors + bold/dim/italic/underline + reset
  const styled = parseAnsiText(
    "\u001b[1;32mPASS\u001b[0m \u001b[2;3;4;91mwarn\u001b[22;23;24;39m plain \u001b[44;97mbadge\u001b[m",
  );
  assert.equal(styled.length, 1);
  assert.deepEqual(styled[0], [
    { text: "PASS", fg: "var(--metis-ansi-green)", bold: true },
    { text: " " },
    {
      text: "warn",
      fg: "var(--metis-ansi-bright-red)",
      dim: true,
      italic: true,
      underline: true,
    },
    { text: " plain " },
    {
      text: "badge",
      fg: "var(--metis-ansi-bright-white)",
      bg: "var(--metis-ansi-blue)",
    },
  ]);

  // 2. 256-color (standard index, 6x6x6 cube, grayscale) & 24-bit TrueColor (semicolon + colon)
  const ext = parseAnsiText(
    "\u001b[38;5;196mred256\u001b[48;5;240mgrayBg\u001b[0m\u001b[38;2;12;34;300mtrue\u001b[38:2::10:20:30mcolon\u001b[0m",
  );
  assert.equal(ext.length, 1);
  assert.deepEqual(ext[0], [
    { text: "red256", fg: "rgb(255, 0, 0)" },
    { text: "grayBg", fg: "rgb(255, 0, 0)", bg: "rgb(88, 88, 88)" },
    { text: "true", fg: "rgb(12, 34, 255)" },
    { text: "colon", fg: "rgb(10, 20, 30)" },
  ]);

  // 3. \r carriage-return progress overwrite & CRLF preservation
  const progress = parseAnsiText(
    "Downloading 40%\rDownloading 80%\r\u001b[32mDownloading 100%\u001b[0m\r\nNext step\r\n",
  );
  assert.equal(progress.length, 2);
  assert.deepEqual(progress[0], [
    { text: "Downloading 100%", fg: "var(--metis-ansi-green)" },
  ]);
  assert.deepEqual(progress[1], [{ text: "Next step" }]);

  // Shorter overwrite clears old line completely instead of leaving garbled tail
  assert.equal(stripAnsiText("Progress 100% [#####]\rDone"), "Done");
  // Trailing standalone \r at EOF does not wipe the line
  assert.equal(stripAnsiText("Keep me\r"), "Keep me");

  // 4. Non-SGR CSI (cursor move / hide cursor), OSC (hyperlink / window title), 2-byte ESC, C0 stripped safely
  const noisy =
    "\u001b]0;Terminal Title\u0007\u001b[?25l\u001b[2A\u001b]8;;https://example.com\u0007Clean\u001b]8;;\u001b\\\u001b(B\u0000 text\u001b[?25h";
  assert.equal(stripAnsiText(noisy), "Clean text");
});

test("All 11 semantic tool views render bespoke zero-card markup with zero hardcoded Input/Output labels", async () => {
  await Promise.all([preloadLanguage("ts"), preloadLanguage("json")]);

  const parent = makeSession("parent-1", {
    subagentChildren: [
      {
        id: "sub-1",
        mode: "one-shot",
        label: "Code Auditor",
        name: "research",
      },
    ],
  });
  const child = makeSession("sub-1", {
    parentSessionId: "parent-1",
    origin: "subagent",
    subagentMode: "one-shot",
    subagentLabel: "Code Auditor",
    status: "done",
  });
  const snap = makeSnapshot([parent, child], "parent-1");

  const readTool: ToolCallItem = {
    id: "t-read",
    name: "read_file",
    toolKind: "read",
    summary: "src/auth.ts",
    status: "done",
    durationMs: 42,
    viewPayload: {
      kind: "read",
      path: "src/auth.ts",
      startLine: 10,
      endLine: 12,
      language: "ts",
      content: "export function verifyToken(raw: string): boolean {\n  return raw.length > 0;\n}",
    },
  };

  const searchTool: ToolCallItem = {
    id: "t-search",
    name: "grep_search",
    toolKind: "search",
    summary: "verifyToken",
    status: "done",
    durationMs: 65,
    viewPayload: {
      kind: "search",
      query: "verifyToken",
      scope: "src",
      totalMatches: 2,
      totalFiles: 1,
      groups: [
        {
          path: "src/auth.ts",
          matches: [
            { line: 10, text: "export function verifyToken(raw: string) {" },
            { line: 42, text: "if (!verifyToken(header)) return false;" },
          ],
        },
      ],
    },
  };

  const editSettledTool: ToolCallItem = {
    id: "t-edit",
    name: "edit_file",
    toolKind: "edit",
    summary: "src/auth.ts",
    status: "done",
    durationMs: 95,
    viewPayload: {
      kind: "edit",
      path: "src/auth.ts",
      added: 1,
      removed: 1,
      unified: [
        "@@ -1,10 +1,10 @@",
        " const line1 = 1;",
        " const line2 = 2;",
        " const line3 = 3;",
        " const line4 = 4;",
        " const line5 = 5;",
        " const line6 = 6;",
        " const line7 = 7;",
        "-export const ok = false;",
        "+export const ok = true;",
      ].join("\n"),
    },
  };

  const editStreamingTool: ToolCallItem = {
    id: "t-edit-stream",
    name: "write_file",
    toolKind: "edit",
    summary: "src/new-feature.ts",
    status: "running",
    streaming: true,
    durationMs: 0,
    viewPayload: {
      kind: "edit",
      path: "src/new-feature.ts",
      added: 2,
      removed: 0,
      after: "export const greeting = 'hello';\nexport const count = 2;",
    },
  };

  const moveTool: ToolCallItem = {
    id: "t-move",
    name: "move_file",
    toolKind: "move",
    summary: "src/old.ts -> src/new.ts",
    status: "done",
    durationMs: 18,
    viewPayload: {
      kind: "delete_move",
      operation: "move",
      entries: [{ path: "src/old.ts", targetPath: "src/new.ts" }],
    },
  };

  const deleteTool: ToolCallItem = {
    id: "t-delete",
    name: "delete_file",
    toolKind: "delete",
    summary: "src/obsolete.ts",
    status: "done",
    durationMs: 12,
    viewPayload: {
      kind: "delete_move",
      operation: "delete",
      entries: [{ path: "src/obsolete.ts" }],
    },
  };

  const execStreamingTool: ToolCallItem = {
    id: "t-exec",
    name: "bash",
    toolKind: "execute",
    command: "corepack pnpm test",
    summary: "corepack pnpm test",
    status: "running",
    streaming: true,
    durationMs: 800,
    viewPayload: {
      kind: "execute",
      command: "corepack pnpm test",
      cwd: "/work/metis",
      stdout: "Downloading 40%\r\u001b[1;32mPASS\u001b[0m all checks\n",
      stderr: "\u001b[31mWARN\u001b[0m deprecation notice\n",
    },
  };

  const longExecLines = Array.from({ length: 35 }, (_, i) => `log line ${i + 1}`).join("\n");
  const execSettledLongTool: ToolCallItem = {
    id: "t-exec-long",
    name: "bash",
    toolKind: "execute",
    command: "seq 1 35",
    summary: "seq 1 35",
    status: "done",
    exitCode: 0,
    durationMs: 120,
    viewPayload: {
      kind: "execute",
      command: "seq 1 35",
      combined: longExecLines,
      exitCode: 0,
    },
  };

  const subagentTool: ToolCallItem = {
    id: "t-sub",
    name: "invoke_subagent",
    toolKind: "subagent",
    summary: "Audit auth module",
    status: "done",
    durationMs: 14_000,
    delegatedChildSessionId: "sub-1",
    inputPreview: JSON.stringify({
      Role: "Code Auditor",
      Prompt: "Audit src/auth.ts for token edge cases.",
    }),
    outputPreview: "**结论**：校验逻辑安全，无空串绕过。",
    subagentProgress: {
      completedSteps: 2,
      runningSteps: 0,
      failedSteps: 0,
      totalSteps: 2,
      recentSteps: [
        {
          id: "st-1",
          name: "read_file",
          toolKind: "read",
          summary: "src/auth.ts",
          status: "done",
          durationMs: 30,
        },
      ],
    },
    nestedToolCalls: [
      {
        id: "st-1",
        name: "read_file",
        toolKind: "read",
        summary: "src/auth.ts",
        status: "done",
        durationMs: 30,
        inputPreview: '{"path":"src/auth.ts"}',
      },
    ],
  };

  const todoTool: ToolCallItem = {
    id: "t-todo",
    name: "update_plan",
    toolKind: "todo",
    summary: "Update plan",
    status: "done",
    durationMs: 15,
    viewPayload: {
      kind: "todo",
      items: [
        { id: "1", content: "实现 ANSI 解析器", status: "completed" },
        { id: "2", content: "升级语义视图", status: "completed" },
        { id: "3", content: "补充回归测试", status: "in_progress" },
        { id: "4", content: "更新文档说明", status: "pending" },
        { id: "5", content: "旧方案清理", status: "cancelled" },
      ],
    },
  };

  const askUserTool: ToolCallItem = {
    id: "t-ask",
    name: "ask_user",
    toolKind: "ask_user",
    summary: "选择主题",
    status: "done",
    durationMs: 3200,
    viewPayload: {
      kind: "ask_user",
      questions: [
        {
          question: "默认使用哪种 OKLCH 氛围主题？",
          answer: "Stone（暖纸墨韵）",
        },
      ],
    },
  };

  const askUserPendingTool: ToolCallItem = {
    id: "t-ask-pending",
    name: "ask_user",
    toolKind: "ask_user",
    summary: "确认部署环境",
    status: "running",
    durationMs: 0,
    viewPayload: {
      kind: "ask_user",
      questions: [
        {
          question: "是否同步发布到测试节点？",
          options: ["是", "否"],
        },
      ],
    },
  };

  const webSearchTool: ToolCallItem = {
    id: "t-web-search",
    name: "web_search",
    toolKind: "fetch",
    summary: "OKLCH color space",
    status: "done",
    durationMs: 310,
    viewPayload: {
      kind: "web",
      mode: "search",
      query: "OKLCH color space",
      results: [
        {
          title: "OKLCH in CSS",
          url: "https://evilmartians.com/chronicles/oklch-in-css",
          domain: "evilmartians.com",
          snippet: "Perceptually uniform color spaces for modern UI tokens.",
        },
        {
          title: "Blocked Unsafe Link",
          url: "javascript:alert(1)",
          domain: "evil.test",
          snippet: "Must never render as href.",
        },
      ],
    },
  };

  const webFetchTool: ToolCallItem = {
    id: "t-web-fetch",
    name: "web_fetch",
    toolKind: "fetch",
    summary: "https://example.com/guide",
    status: "done",
    durationMs: 280,
    viewPayload: {
      kind: "web",
      mode: "fetch",
      url: "https://example.com/guide",
      markdown: "## 安装指南\n\n运行 `corepack pnpm install` 即可完成依赖准备。",
    },
  };

  const skillTool: ToolCallItem = {
    id: "t-skill",
    name: "load_skill",
    toolKind: "skill",
    summary: "ui-design",
    status: "done",
    durationMs: 22,
    outputPreview: "RAW_SKILL_BODY_SHOULD_NEVER_DUMP\n".repeat(50),
    viewPayload: {
      kind: "skill",
      name: "ui-design",
      description: "Metis Desktop / TUI / Mobile UI/UX 规范",
      path: ".agents/skills/ui-design/SKILL.md",
    },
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
    viewPayload: {
      kind: "mcp",
      server: "github",
      tool: "list_issues",
      args: {
        state: "open",
        filters: { label: "bug", limit: 5 },
      },
      resultText: '{"count":2,"items":[{"id":101,"title":"Fix streaming"}]}',
    },
  };

  const genericMarkdownTool: ToolCallItem = {
    id: "t-other",
    name: "custom_audit",
    summary: "audit report",
    status: "done",
    durationMs: 40,
    inputPreview: '{"target":"apps/desktop"}',
    outputPreview: "## 检查结果\n\n- **零违规**\n- 全部通过",
  };

  // Intent classification covers all canonical kinds
  assert.equal(resolveToolEffectiveKind(skillTool), "skill");
  assert.equal(resolveToolRenderIntent(skillTool), "skill");
  assert.equal(resolveToolRenderIntent(todoTool), "todo");
  assert.equal(resolveToolRenderIntent(askUserTool), "ask_user");
  assert.equal(resolveToolRenderIntent(moveTool), "delete_move");
  assert.equal(resolveToolRenderIntent(deleteTool), "delete_move");
  assert.equal(resolveToolRenderIntent(webSearchTool), "exploration");

  // Dual-gutter diff rows track exact old/new line numbers
  const dualRows = buildDualGutterDiffRows({
    unified: editSettledTool.viewPayload?.kind === "edit" ? editSettledTool.viewPayload.unified : "",
  });
  assert.ok(dualRows.some((r) => r.kind === "del" && r.oldLine === 8 && r.code === "export const ok = false;"));
  assert.ok(dualRows.some((r) => r.kind === "add" && r.newLine === 8 && r.code === "export const ok = true;"));

  // Render each single view in detailed mode (avoiding rollup by interleaving with non-exploration tools)
  const html = renderToStaticMarkup(
    wrapBridge(
      snap,
      React.createElement(ToolTimeline, {
        tools: [
          readTool,
          editSettledTool,
          searchTool,
          editStreamingTool,
          moveTool,
          deleteTool,
          execStreamingTool,
          execSettledLongTool,
          subagentTool,
          todoTool,
          askUserTool,
          askUserPendingTool,
          webSearchTool,
          mcpTool,
          webFetchTool,
          skillTool,
          genericMarkdownTool,
        ],
        density: "detailed",
        onOpenFile: () => {},
        onSelectSession: () => {},
      }),
    ),
  );

  // 1. Read view
  assert.ok(html.includes("读取"));
  assert.ok(html.includes("L10–L12"));
  assert.ok(html.includes('data-testid="tool-read-code-surface"'));
  assert.ok(html.includes("在右侧打开"));
  assert.ok(html.includes("metis-syn-keyword"));

  // 2. Search view
  assert.ok(html.includes("搜索"));
  assert.ok(html.includes("2 处 · 1 文件"));
  assert.ok(html.includes('data-testid="tool-search-groups"'));
  assert.ok(html.includes("L10"));
  assert.ok(html.includes('<mark class="metis-code-match">verifyToken</mark>'));

  // 3. Edit settled + streaming views (with Lezer highlighting & context folding > 6 ctx lines)
  assert.ok(html.includes("修改"));
  assert.ok(html.includes("正在写入"));
  assert.ok(html.includes('data-testid="tool-edit-streaming-code"'));
  assert.ok(html.includes('data-testid="tool-diff-lines"'));
  assert.ok(html.includes('data-testid="tool-diff-fold-btn"'));
  assert.ok(html.includes("展开 3 行未变更上下文"));
  assert.ok(!html.includes("tool-surface-head"));

  // 4. Delete / Move views
  assert.ok(html.includes('data-testid="tool-card-delete-move"'));
  assert.ok(html.includes('data-testid="tool-delete-move-list"'));
  assert.ok(html.includes("移动"));
  assert.ok(html.includes("src/old.ts → src/new.ts"));
  assert.ok(html.includes("删除"));
  assert.ok(html.includes("src/obsolete.ts"));

  // 5. Execute view (ANSI colors + CR overwrite + stderr rail + settled >30 line collapse)
  assert.ok(html.includes('data-testid="tool-card-terminal"'));
  assert.ok(html.includes('data-testid="tool-live-timer"'));
  assert.ok(html.includes('data-testid="tool-ansi-stdout"'));
  assert.ok(html.includes('data-testid="tool-ansi-stderr"'));
  assert.ok(html.includes("var(--metis-ansi-green)"));
  assert.ok(!html.includes("Downloading 40%"));
  assert.ok(html.includes("复制命令"));
  assert.ok(html.includes("复制输出"));
  assert.ok(html.includes('data-testid="tool-terminal-collapse-toggle"'));
  assert.ok(html.includes("展开其余 5 行"));

  // 6. Subagent view
  assert.ok(html.includes('data-testid="tool-card-subagent"'));
  assert.ok(html.includes('data-testid="tool-subagent-drilldown"'));
  assert.ok(html.includes("委派任务"));
  assert.ok(html.includes("tool-subagent-step-btn"));
  assert.ok(html.includes("结果摘要"));
  assert.ok(html.includes("<strong>结论</strong>"));

  // 7. Todo view
  assert.ok(html.includes('data-testid="tool-card-todo"'));
  assert.ok(html.includes("更新计划"));
  assert.ok(html.includes("2/5 已完成"));
  assert.ok(html.includes('data-testid="tool-todo-list"'));
  assert.ok(html.includes("✓"));
  assert.ok(html.includes("◉"));
  assert.ok(html.includes("○"));
  assert.ok(html.includes("×"));

  // 8. AskUser view (answered + pending with options)
  assert.ok(html.includes('data-testid="tool-card-ask-user"'));
  assert.ok(html.includes("询问用户"));
  assert.ok(html.includes("已回复"));
  assert.ok(html.includes("待回复"));
  assert.ok(html.includes("等待用户回复…"));
  assert.ok(html.includes("选项：是 · 否"));
  assert.ok(html.includes('data-testid="tool-ask-user-qa"'));
  assert.ok(html.includes("Stone（暖纸墨韵）"));

  // 9. Web search + fetch views (safe http(s) links only)
  assert.ok(html.includes("检索"));
  assert.ok(html.includes("2 条结果"));
  assert.ok(html.includes('data-testid="tool-web-results"'));
  assert.ok(html.includes('href="https://evilmartians.com/chronicles/oklch-in-css"'));
  assert.equal(html.includes('href="javascript:'), false);
  assert.ok(html.includes("抓取"));
  assert.ok(html.includes('data-testid="tool-web-markdown"'));
  assert.ok(html.includes("安装指南"));

  // 10. Skill metadata view (NEVER dumps raw SKILL.md body)
  assert.ok(html.includes('data-testid="tool-card-skill"'));
  assert.ok(html.includes("加载技能"));
  assert.ok(html.includes('data-testid="tool-skill-meta"'));
  assert.ok(html.includes(".agents/skills/ui-design/SKILL.md"));
  assert.equal(html.includes("RAW_SKILL_BODY_SHOULD_NEVER_DUMP"), false);

  // 11. MCP KV table + JSON result & Generic Markdown result
  assert.ok(html.includes('data-testid="tool-kv-table"'));
  assert.ok(html.includes('data-testid="tool-kv-nested-json"'));
  assert.ok(html.includes('data-testid="tool-smart-json"'));
  assert.ok(html.includes('data-testid="tool-smart-markdown"'));

  // Zero hardcoded English "Input" / "Output" labels anywhere in rendered tool views
  assert.equal(html.includes(">Input<"), false);
  assert.equal(html.includes(">Output<"), false);

  // Expanded ExplorationRollupRow renders bespoke Read / Search / Web views for each child step
  const rollupEntries = groupToolTimelineEntries([
    readTool,
    searchTool,
    webSearchTool,
  ]);
  assert.equal(rollupEntries.length, 1);
  assert.equal(rollupEntries[0]?.kind, "exploration-rollup");
  if (rollupEntries[0]?.kind === "exploration-rollup") {
    const rollupHtml = renderToStaticMarkup(
      React.createElement(ExplorationRollupRow, {
        entry: rollupEntries[0],
        isExpanded: true,
        onToggle: () => {},
        stepExpandedMap: {
          [readTool.id]: true,
          [searchTool.id]: true,
          [webSearchTool.id]: true,
        },
        onToggleStep: () => {},
        onOpenFile: () => {},
      }),
    );
    assert.ok(rollupHtml.includes('data-testid="tool-read-code-surface"'));
    assert.ok(rollupHtml.includes('data-testid="tool-search-groups"'));
    assert.ok(rollupHtml.includes('data-testid="tool-web-results"'));
    assert.equal(rollupHtml.includes(">Input<"), false);
    assert.equal(rollupHtml.includes(">Output<"), false);
  }
});

test("ToolTimeline auto-expands streaming edit/execute in standard density and settles cleanly when done", () => {
  const streamingEdit: ToolCallItem = {
    id: "stream-edit",
    name: "write_file",
    toolKind: "edit",
    summary: "src/live.ts",
    status: "running",
    streaming: true,
    durationMs: 0,
    viewPayload: {
      kind: "edit",
      path: "src/live.ts",
      after: "export const live = true;",
      added: 1,
      removed: 0,
    },
  };
  const settledEdit: ToolCallItem = {
    ...streamingEdit,
    id: "settled-edit",
    status: "done",
    streaming: undefined,
    durationMs: 88,
  };
  const streamingExec: ToolCallItem = {
    id: "stream-exec",
    name: "bash",
    toolKind: "execute",
    command: "pnpm build",
    summary: "pnpm build",
    status: "running",
    durationMs: 0,
    outputTail: "Building...",
  };

  assert.equal(shouldAutoExpandStreamingTool(streamingEdit, "edit"), true);
  assert.equal(shouldAutoExpandStreamingTool(settledEdit, "edit"), false);
  assert.equal(shouldAutoExpandStreamingTool(streamingExec, "execute"), true);

  const standardHtml = renderToStaticMarkup(
    wrapBridge(
      null,
      React.createElement(ToolTimeline, {
        tools: [streamingEdit, settledEdit, streamingExec],
        density: "standard",
        onOpenFile: () => {},
      }),
    ),
  );

  // Streaming edit and running execute auto-expand in standard density
  assert.ok(standardHtml.includes('data-testid="tool-edit-streaming-code"'));
  assert.ok(standardHtml.includes('data-testid="tool-ansi-stdout"'));
  assert.ok(standardHtml.includes("Building..."));
  // Settled edit remains collapsed cleanly (no dual-gutter diff expanded in standard mode)
  assert.equal(standardHtml.includes('data-testid="tool-diff-lines"'), false);
});

test("AssistantBlocks threads streaming to MarkdownBody (Mermaid safe) and renders reasoning traces as Markdown", () => {
  const streamingMsg = {
    id: "m-stream-1",
    seq: 1,
    role: "assistant" as const,
    content: "",
    timestamp: "12:00",
    streaming: true,
    blocks: [
      {
        kind: "reasoning" as const,
        text: "检查 **关键路径**：\n\n- `apps/desktop/renderer/App.tsx`\n- 验证流式 Mermaid",
        reasoningTokens: 256,
      },
      {
        kind: "text" as const,
        text: "```mermaid\nflowchart LR\n  A -->\n```",
      },
    ],
  };

  const detailedHtml = renderToStaticMarkup(
    wrapBridge(
      null,
      React.createElement(AssistantBlocks, {
        msg: streamingMsg,
        density: "detailed",
        onOpenFile: () => {},
      }),
    ),
  );

  // Reasoning block uses MarkdownBody compact + exposes data-testid="reasoning-block"
  assert.ok(detailedHtml.includes('data-testid="reasoning-block"'));
  assert.ok(detailedHtml.includes('class="md-body md-body-compact"'));
  assert.ok(detailedHtml.includes("<strong>关键路径</strong>"));
  assert.ok(detailedHtml.includes('data-file-ref="apps/desktop/renderer/App.tsx"'));
  // Streaming Mermaid stays in pending state (no settled error flash while streaming)
  assert.ok(detailedHtml.includes('data-testid="mermaid-diagram"'));
  assert.ok(detailedHtml.includes('data-state="pending"'));
  assert.equal(detailedHtml.includes('data-testid="mermaid-error-notice"'), false);

  // Source-level contract: BOTH <MarkdownBody> call sites in AssistantBlocks thread streaming
  const assistantSrc = readFileSync(
    fileURLToPath(
      new URL("../renderer/components/AssistantBlocks.tsx", import.meta.url),
    ),
    "utf8",
  );
  const streamingProps = assistantSrc.match(/streaming=\{Boolean\(msg\.streaming\)\}/g);
  assert.equal(
    streamingProps?.length,
    2,
    "AssistantBlocks must pass streaming={Boolean(msg.streaming)} at both MarkdownBody text render sites",
  );
});

test("stream.css enforces zero-card borderless surfaces on subagent/diff/terminal and preserves Track 1A/2D/3.2B styles", () => {
  const css = readFileSync(
    fileURLToPath(new URL("../renderer/styles/stream.css", import.meta.url)),
    "utf8",
  );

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

  // Zero outer border card boxes on .tool-subagent-block, .tool-diff-surface, .tool-terminal-surface
  const subagentCss = getRuleBodies(".tool-subagent-block").join("\n");
  assert.ok(subagentCss.includes("border: none;"));
  assert.ok(subagentCss.includes("background: transparent;"));
  assert.equal(subagentCss.includes("border: 1px solid"), false);

  const diffSurfaceCss = getRuleBodies(".tool-diff-surface").join("\n");
  assert.ok(diffSurfaceCss.includes("border: none;"));
  assert.ok(diffSurfaceCss.includes("background: transparent;"));
  assert.equal(diffSurfaceCss.includes("border: 1px solid"), false);

  const termSurfaceCss = getRuleBodies(".tool-terminal-surface").join("\n");
  assert.ok(termSurfaceCss.includes("border: none;"));
  assert.ok(termSurfaceCss.includes("background: transparent;"));
  assert.equal(termSurfaceCss.includes("border: 1px solid"), false);

  // Redundant 26px .tool-surface-head bar is completely removed
  assert.equal(getRuleBodies(".tool-surface-head").length, 0);

  // Restrained 12px tool micro-hues wired to --metis-tool-* tokens
  assert.ok(css.includes("var(--metis-tool-read)"));
  assert.ok(css.includes("var(--metis-tool-edit)"));
  assert.ok(css.includes("var(--metis-tool-exec)"));
  assert.ok(css.includes("var(--metis-tool-agent)"));
  assert.ok(css.includes("var(--metis-tool-web)"));
  assert.ok(css.includes("var(--metis-tool-error"));

  // Theme-aware 16-color ANSI palette defined for both dark and light themes
  assert.ok(css.includes("--metis-ansi-green:"));
  assert.ok(css.includes('[data-theme="light"]'));

  // Track 1A, Track 2D, Track 3.2B styles preserved intact
  assert.ok(css.includes(".md-body"));
  assert.ok(css.includes(".md-callout"));
  assert.ok(css.includes(".md-mermaid-block"));
  assert.ok(css.includes(".receipt-editorial-rule"));
  assert.ok(css.includes('.thread-stage[data-density="compact"]'));
});

test("parseAnsiText bounds pathological SGR/huge inputs, strips 8-bit C1 controls, and ignores truncated extended colors safely", () => {
  // 1. 8-bit C1 DCS/APC/OSC & raw C1 control bytes stripped completely
  const c1Noisy = "A\u0090ignored-dcs\u009cB\u009fignored-apc\u001b\\C\u0085\u008fD";
  assert.equal(stripAnsiText(c1Noisy), "ABCD");

  // 2. Truncated 38;2;255;0m does NOT leak '2' as dim attribute
  const truncatedTrueColor = parseAnsiText("\u001b[38;2;255;0mtext");
  assert.deepEqual(truncatedTrueColor, [[{ text: "text" }]]);

  // 3. Pathological 20,000-param SGR sequence stays fast and bounded
  const hugeSgr = `\u001b[${"1;".repeat(20_000)}32mclean`;
  const t0 = performance.now();
  const parsedSgr = parseAnsiText(hugeSgr);
  assert.equal(performance.now() - t0 < 100, true);
  assert.equal(
    parsedSgr.map((l) => l.map((s) => s.text).join("")).join("\n"),
    "clean",
  );

  // 4. Huge >256KB input retains safe tail without splitting surrogate pairs
  const hugeInput = `${"A".repeat(300_000)}🚀TAIL`;
  const tailText = stripAnsiText(hugeInput);
  assert.equal(tailText.endsWith("🚀TAIL"), true);
  assert.equal(tailText.length <= 256 * 1024, true);
  assert.equal(tailText.includes("\uFFFD"), false);
});

test("WebToolView blocks control-character obfuscated URLs alongside non-http(s) schemes", () => {
  const html = renderToStaticMarkup(
    wrapBridge(
      makeSnapshot([makeSession("s-web-sec")]),
      React.createElement(ToolTimeline, {
        density: "detailed",
        tools: [
          {
            id: "web-sec-1",
            name: "web_search",
            toolKind: "fetch",
            summary: "security test",
            status: "done",
            durationMs: 12,
            viewPayload: {
              kind: "web",
              mode: "search",
              query: "sec",
              results: [
                {
                  title: "Safe HTTPS",
                  url: "https://example.com/docs",
                },
                {
                  title: "Control Char URL",
                  url: "https://evil.test/\tbad",
                },
                {
                  title: "JS Scheme",
                  url: "javascript:alert(1)",
                },
              ],
            },
          },
        ],
      }),
    ),
  );

  assert.ok(html.includes('href="https://example.com/docs"'));
  assert.equal(html.includes("javascript:alert"), false);
  assert.equal(html.includes("evil.test"), false);
});

test("Wave 2B: semantically upgraded MCP tools route to rich cards with origin badges & exploration rollup while generic MCP stays on McpToolCard", async () => {
  await preloadLanguage("ts");
  const snap = makeSnapshot([makeSession("s-mcp-rich")]);

  const mcpRead: ToolCallItem = {
    id: "mcp-read-1",
    name: "call_mcp_tool",
    toolKind: "mcp",
    mcpServer: "fs",
    mcpTool: "read_file",
    mcpSemanticKind: "read",
    summary: "src/config.ts",
    status: "done",
    durationMs: 25,
    viewPayload: {
      kind: "read",
      path: "src/config.ts",
      startLine: 1,
      endLine: 2,
      language: "ts",
      content: "export const port = 3000;\n",
    },
  };

  const mcpSearch: ToolCallItem = {
    id: "mcp-search-1",
    name: "call_mcp_tool",
    toolKind: "mcp",
    mcpServer: "fs",
    mcpTool: "grep_search",
    mcpSemanticKind: "search",
    summary: "port",
    status: "done",
    durationMs: 30,
    viewPayload: {
      kind: "search",
      query: "port",
      totalMatches: 1,
      totalFiles: 1,
      groups: [
        {
          path: "src/config.ts",
          matches: [{ line: 1, text: "export const port = 3000;" }],
        },
      ],
    },
  };

  const mcpFetch: ToolCallItem = {
    id: "mcp-fetch-1",
    name: "mcp__firecrawl__web_fetch",
    toolKind: "mcp",
    mcpServer: "firecrawl",
    mcpTool: "web_fetch",
    mcpSemanticKind: "fetch",
    summary: "https://example.com/api",
    status: "done",
    durationMs: 120,
    viewPayload: {
      kind: "web",
      mode: "fetch",
      url: "https://example.com/api",
      markdown: "# API Docs",
    },
  };

  const mcpWrite: ToolCallItem = {
    id: "mcp-write-1",
    name: "call_mcp_tool",
    toolKind: "mcp",
    mcpServer: "fs",
    mcpTool: "write_file",
    mcpSemanticKind: "edit",
    summary: "src/new.ts",
    status: "done",
    durationMs: 40,
    viewPayload: {
      kind: "edit",
      path: "src/new.ts",
      after: "export const created = true;\n",
      added: 1,
      removed: 0,
    },
  };

  const mcpExec: ToolCallItem = {
    id: "mcp-exec-1",
    name: "call_mcp_tool",
    toolKind: "mcp",
    mcpServer: "sh",
    mcpTool: "run_command",
    mcpSemanticKind: "execute",
    brief: "Run unit checks",
    command: "pnpm test",
    summary: "Run unit checks",
    status: "done",
    durationMs: 250,
    viewPayload: {
      kind: "execute",
      command: "pnpm test",
      brief: "Run unit checks",
      combined: "ALL PASS",
      exitCode: 0,
    },
  };

  const mcpDelete: ToolCallItem = {
    id: "mcp-del-1",
    name: "call_mcp_tool",
    toolKind: "mcp",
    mcpServer: "fs",
    mcpTool: "delete_file",
    mcpSemanticKind: "delete",
    summary: "src/old.ts",
    status: "done",
    durationMs: 15,
    viewPayload: {
      kind: "delete_move",
      operation: "delete",
      entries: [{ path: "src/old.ts" }],
    },
  };

  const genericGithubMcp: ToolCallItem = {
    id: "mcp-gh-1",
    name: "mcp__github__list_issues",
    toolKind: "mcp",
    mcpServer: "github",
    mcpTool: "list_issues",
    summary: "mcp__github__list_issues",
    brief: "List open GitHub issues",
    status: "done",
    durationMs: 140,
    inputPreview: JSON.stringify({
      repo: "metis",
      state: "open",
      toolSummary: "List open GitHub issues",
    }),
    outputPreview: '{"count":1}',
  };

  const externalLazyMcp: ToolCallItem = {
    id: "mcp-slack-1",
    name: "call_mcp_tool",
    toolKind: "mcp",
    mcpServer: "slack",
    mcpTool: "list_channels",
    mcpSemanticKind: "read",
    summary: "call_mcp_tool",
    brief: "List team Slack channels",
    status: "done",
    durationMs: 65,
    inputPreview: JSON.stringify({
      ServerName: "slack",
      ToolName: "list_channels",
      Arguments: { limit: 20, toolSummary: "Drop me" },
      toolSummary: "List team Slack channels",
    }),
    outputPreview: '{"channels":[]}',
  };

  const metisWorkQueryMcp: ToolCallItem = {
    id: "mcp-work-1",
    name: "call_mcp_tool",
    toolKind: "mcp",
    mcpServer: "metis-work",
    mcpTool: "work_query",
    mcpSemanticKind: "read",
    summary: "call_mcp_tool",
    brief: "Query active work items",
    status: "done",
    durationMs: 55,
    inputPreview: JSON.stringify({
      ServerName: "metis-work",
      ToolName: "work_query",
      Arguments: { scope: "active", toolSummary: "Drop me" },
      toolSummary: "Query active work items",
    }),
    outputPreview: '{"items":[]}',
  };

  // Display kind & render intent routing
  assert.equal(resolveToolDisplayKind(mcpRead), "read");
  assert.equal(resolveToolDisplayKind(mcpSearch), "search");
  assert.equal(resolveToolDisplayKind(mcpFetch), "fetch");
  assert.equal(resolveToolDisplayKind(mcpWrite), "edit");
  assert.equal(resolveToolDisplayKind(mcpExec), "execute");
  assert.equal(resolveToolDisplayKind(mcpDelete), "delete");
  assert.equal(resolveToolDisplayKind(genericGithubMcp), "mcp");
  assert.equal(resolveToolDisplayKind(metisWorkQueryMcp), "mcp");

  assert.equal(resolveToolRenderIntent(mcpRead), "exploration");
  assert.equal(resolveToolRenderIntent(mcpSearch), "exploration");
  assert.equal(resolveToolRenderIntent(mcpFetch), "exploration");
  assert.equal(resolveToolRenderIntent(mcpWrite), "diff");
  assert.equal(resolveToolRenderIntent(mcpExec), "terminal");
  assert.equal(resolveToolRenderIntent(mcpDelete), "delete_move");
  assert.equal(resolveToolRenderIntent(genericGithubMcp), "mcp");
  assert.equal(resolveToolRenderIntent(metisWorkQueryMcp), "mcp");

  // Consecutive semantically upgraded MCP exploration calls roll up accurately
  const grouped = groupToolTimelineEntries([mcpRead, mcpSearch, mcpFetch, mcpWrite]);
  assert.equal(grouped.length, 2);
  assert.equal(grouped[0]?.kind, "exploration-rollup");
  if (grouped[0]?.kind === "exploration-rollup") {
    assert.deepEqual(grouped[0].counts, { read: 1, search: 1, fetch: 1 });
  }
  assert.equal(grouped[1]?.kind, "single");
  if (grouped[1]?.kind === "single") {
    assert.equal(grouped[1].intent, "diff");
    assert.equal(grouped[1].resolvedKind, "edit");
  }

  // Render rich MCP cards + generic MCP cards in detailed mode
  const html = renderToStaticMarkup(
    wrapBridge(
      snap,
      React.createElement(ToolTimeline, {
        density: "detailed",
        tools: [
          mcpRead,
          mcpWrite,
          mcpSearch,
          mcpExec,
          mcpFetch,
          mcpDelete,
          genericGithubMcp,
          externalLazyMcp,
          metisWorkQueryMcp,
        ],
        onOpenFile: () => {},
      }),
    ),
  );

  // Rich MCP cards render with semantic views + subtle .tool-mcp-origin-badge
  assert.ok(html.includes('data-testid="tool-mcp-origin-badge"'));
  assert.ok(html.includes('title="MCP · fs / read_file"'));
  assert.ok(html.includes('title="MCP · fs / write_file"'));
  assert.ok(html.includes('title="MCP · fs / grep_search"'));
  assert.ok(html.includes('title="MCP · sh / run_command"'));
  assert.ok(html.includes('title="MCP · firecrawl / web_fetch"'));
  assert.ok(html.includes('title="MCP · fs / delete_file"'));
  // diffVerb uses tool.mcpTool ("write_file") -> "写入"
  assert.ok(html.includes(">写入<"));

  // External generic/lazy MCP cards stay on McpToolCard with brief subtitle, semantic tone icon, and stripped synthetic keys
  assert.ok(html.includes('data-testid="tool-card-mcp"'));
  assert.ok(html.includes("github / "));
  assert.ok(html.includes("list_issues"));
  assert.ok(html.includes("List open GitHub issues"));
  assert.ok(html.includes("slack / "));
  assert.ok(html.includes("list_channels"));
  assert.ok(html.includes("List team Slack channels"));
  assert.ok(html.includes("tone-read"));
  assert.equal(html.includes("toolSummary"), false);
  assert.equal(html.includes("ServerName"), false);

  // Built-in metis-work upgrades to dedicated MetisWorkCard cleanly
  assert.ok(html.includes('data-testid="tool-card-work"'));
  assert.ok(html.includes("查询事项"));
  assert.ok(html.includes("Query active work items"));
  assert.ok(html.includes("暂无匹配事项"));

  // CSS contract: .tool-mcp-origin-badge uses semantic tokens and never 999px capsule radius
  const css = readFileSync(
    fileURLToPath(new URL("../renderer/styles/stream.css", import.meta.url)),
    "utf8",
  );
  const badgeMatch = /\.tool-mcp-origin-badge\s*\{([^}]*)\}/.exec(css);
  assert.ok(badgeMatch?.[1], ".tool-mcp-origin-badge CSS rule must exist");
  assert.ok(badgeMatch[1].includes("var(--metis-"));
  assert.equal(badgeMatch[1].includes("999px"), false);

  // CSS contract: metis-agents management, subagent meta, and built-in Metis MCP styles obey zero-card / anti-pill rules
  const rosterMatch = /\.tool-subagent-roster-row\s*\{([^}]*)\}/.exec(css);
  assert.ok(rosterMatch?.[1], ".tool-subagent-roster-row CSS rule must exist");
  assert.equal(rosterMatch[1].includes("999px"), false);
  const metaRowMatch = /\.tool-subagent-meta-row\s*\{([^}]*)\}/.exec(css);
  assert.ok(metaRowMatch?.[1], ".tool-subagent-meta-row CSS rule must exist");
  assert.ok(metaRowMatch[1].includes("var(--metis-"));
  const metisTagMatch = /\.tool-metis-inline-tag\s*\{([^}]*)\}/.exec(css);
  assert.ok(metisTagMatch?.[1], ".tool-metis-inline-tag CSS rule must exist");
  assert.equal(metisTagMatch[1].includes("999px"), false);
  assert.ok(metisTagMatch[1].includes("var(--metis-"));
});

test("Built-in Metis MCP cards render crisp Chinese names & semantic views across all 5 servers without hijacking external MCPs", async () => {
  const {
    formatApprovalToolName,
    formatToolDisplayName,
    isRedundantToolDisplaySubtitle,
  } = await import("../renderer/bridge/tool-display-utils.ts");
  const snap = makeSnapshot([makeSession("s-metis-mcp-all")]);

  // 1. Naming & approval normalization + fail-closed foreign server isolation (Critical #1 & Major #4)
  assert.equal(formatApprovalToolName("metis-config/config_propose"), "更新配置");
  assert.equal(formatApprovalToolName("metis_config/config_propose"), "更新配置");
  assert.equal(
    formatApprovalToolName("metis-terminal / run_command — Run CI"),
    "执行命令 · Run CI",
  );
  assert.equal(formatApprovalToolName("mcp__github__create_issue"), "github / create_issue");
  assert.equal(formatApprovalToolName("MCP/github/create_issue"), "github / create_issue");
  assert.equal(
    formatApprovalToolName("metis-config_deadbeef/config_propose"),
    "metis-config_deadbeef / config_propose",
  );
  // Fail-closed: single-underscore shadowed server MUST NOT spoof built-in Chinese label!
  assert.notEqual(
    formatApprovalToolName("mcp_metis-config_deadbeef_config_propose"),
    "更新配置",
  );
  // File paths, URLs, and free-form titles containing `/` MUST remain intact!
  assert.equal(formatApprovalToolName("roles/reviewer.md"), "roles/reviewer.md");
  assert.equal(formatApprovalToolName("host/permissions.json"), "host/permissions.json");
  assert.equal(formatApprovalToolName("Edit apps/desktop/foo.ts"), "Edit apps/desktop/foo.ts");
  assert.equal(formatApprovalToolName("Fetch https://example.com/a"), "Fetch https://example.com/a");
  assert.equal(
    formatToolDisplayName({
      name: "mcp_metis-search_615bb563_search_files",
      mcpServer: "metis-search",
      mcpTool: "search_files",
    }),
    "查找文件",
  );
  assert.equal(
    isRedundantToolDisplaySubtitle("Run mcp_metis-config_config_read", {
      name: "mcp_metis-config_config_read",
      mcpServer: "metis-config",
      mcpTool: "config_read",
    }),
    true,
  );

  const tools: ToolCallItem[] = [
    // metis-terminal / run_command background launch with empty output (must NOT leak raw JSON!)
    {
      id: "term-bg-1",
      name: "mcp_metis-terminal_f40692af_run_command",
      toolKind: "execute",
      mcpServer: "metis-terminal",
      mcpTool: "run_command",
      summary: "Run mcp_metis-terminal_f40692af_run_command",
      status: "done",
      durationMs: 40,
      command: "pnpm dev",
      inputPreview: JSON.stringify({ command: "pnpm dev", background: true }),
      outputPreview: JSON.stringify({
        taskId: "task-bg-99887766",
        status: "running",
        command: "pnpm dev",
        output: "",
        totalBytes: 0,
      }),
      viewPayload: {
        kind: "execute",
        command: "pnpm dev",
        cwd: "/repo/metis",
      },
    },
    // metis-terminal / task_output
    {
      id: "term-out-1",
      name: "mcp_metis-terminal_f40692af_task_output",
      toolKind: "mcp",
      mcpServer: "metis-terminal",
      mcpTool: "task_output",
      mcpSemanticKind: "execute",
      summary: "Run mcp_metis-terminal_f40692af_task_output",
      status: "done",
      durationMs: 18,
      outputPreview: JSON.stringify({
        taskId: "task-bg-99887766",
        status: "running",
        command: "pnpm dev",
        cwd: "/repo/metis",
        output: "\u001b[32mServer ready on :3000\u001b[0m\n",
        offset: 0,
        nextOffset: 24,
        totalBytes: 120,
        hasMore: true,
      }),
    },
    // metis-terminal / task_list
    {
      id: "term-list-1",
      name: "mcp_metis-terminal_f40692af_task_list",
      toolKind: "mcp",
      mcpServer: "metis-terminal",
      mcpTool: "task_list",
      mcpSemanticKind: "execute",
      summary: "task_list",
      status: "done",
      durationMs: 9,
      outputPreview: JSON.stringify({
        tasks: [
          {
            taskId: "task-bg-99887766",
            status: "running",
            command: "pnpm dev",
            pid: 42100,
            totalBytes: 2048,
            background: true,
          },
          {
            taskId: "task-done-1",
            status: "completed",
            command: "pnpm test",
            exitCode: 0,
            totalBytes: 512,
          },
        ],
      }),
    },
    // metis-search / search_files + empty result JSON (must render 未找到匹配结果, not raw JSON)
    {
      id: "search-files-1",
      name: "mcp_metis-search_615bb563_search_files",
      toolKind: "search",
      mcpServer: "metis-search",
      mcpTool: "search_files",
      summary: "Run mcp_metis-search_615bb563_search_files",
      status: "done",
      durationMs: 22,
      outputPreview: '{"files":[],"totalMatches":0}',
      viewPayload: {
        kind: "search",
        query: "*.nonexistent",
        groups: [],
        totalFiles: 0,
        totalMatches: 0,
      },
    },
    // metis-terminal / task_control (kill)
    {
      id: "term-ctrl-1",
      name: "mcp_metis-terminal_f40692af_task_control",
      toolKind: "mcp",
      mcpServer: "metis-terminal",
      mcpTool: "task_control",
      mcpSemanticKind: "execute",
      summary: "task_control",
      status: "done",
      durationMs: 12,
      inputPreview: JSON.stringify({ task_id: "task-bg-99887766", action: "kill" }),
      outputPreview: JSON.stringify({
        taskId: "task-bg-99887766",
        action: "kill",
        ok: true,
        status: "killed",
        signal: "SIGTERM",
      }),
    },
    // metis-search / search_content
    {
      id: "search-content-1",
      name: "mcp_metis-search_615bb563_search_content",
      toolKind: "search",
      mcpServer: "metis-search",
      mcpTool: "search_content",
      summary: "Run mcp_metis-search_615bb563_search_content",
      status: "done",
      durationMs: 31,
      viewPayload: {
        kind: "search",
        query: "MetisConfigCard",
        scope: "apps/desktop",
        groups: [
          {
            path: "apps/desktop/renderer/components/ToolCallCards.tsx",
            matches: [{ line: 6719, text: "export function MetisConfigCard({" }],
          },
        ],
        totalFiles: 1,
        totalMatches: 1,
      },
    },
    // metis-config / config_read (roles, permissions, env)
    {
      id: "cfg-roles-1",
      name: "mcp_metis-config_15ad1173_config_read",
      toolKind: "mcp",
      mcpServer: "metis-config",
      mcpTool: "config_read",
      summary: "Run mcp_metis-config_15ad1173_config_read",
      status: "done",
      durationMs: 14,
      inputPreview: JSON.stringify({ target: "roles" }),
      outputPreview: JSON.stringify({
        target: "roles",
        totalRoles: 2,
        truncated: false,
        roles: [
          {
            id: "orchestrator",
            name: "任务编排",
            builtin: true,
            isDefault: true,
            sandbox: "workspace-write",
            capabilities: ["fs.read", "fs.write"],
          },
          {
            id: "reviewer",
            name: "对抗审查顾问",
            builtin: true,
            sandbox: "read-only",
            capabilities: ["fs.read"],
          },
        ],
      }),
    },
    {
      id: "cfg-perms-1",
      name: "mcp_metis-config_15ad1173_config_read",
      toolKind: "mcp",
      mcpServer: "metis-config",
      mcpTool: "config_read",
      summary: "config_read",
      status: "done",
      durationMs: 11,
      inputPreview: JSON.stringify({ target: "permissions" }),
      outputPreview: JSON.stringify({
        target: "permissions",
        totalRules: 2,
        truncated: false,
        baseline: {
          schemaVersion: 1,
          rules: [
            {
              capability: "metis.config",
              effect: "ask_strict",
              match: { configOps: ["write_role"] },
              reason: "修改角色须严格确认",
            },
            {
              capability: "terminal.exec",
              effect: "deny",
              match: { commands: ["rm -rf /"] },
              reason: "禁止破坏根目录",
            },
          ],
        },
      }),
    },
    {
      id: "cfg-env-1",
      name: "mcp_metis-config_15ad1173_config_read",
      toolKind: "mcp",
      mcpServer: "metis-config",
      mcpTool: "config_read",
      summary: "config_read",
      status: "done",
      durationMs: 10,
      inputPreview: JSON.stringify({ target: "env" }),
      outputPreview: JSON.stringify({
        target: "env",
        shell: { configured: "auto", resolved: "/bin/zsh", dialect: "zsh", source: "SHELL" },
        direnv: { available: true, version: "2.35.0", mode: "enabled", activeForCwd: true },
        cwd: "/repo/metis",
      }),
    },
    // metis-config / config_propose (with unified diff)
    {
      id: "cfg-propose-1",
      name: "mcp_metis-config_15ad1173_config_propose",
      toolKind: "mcp",
      mcpServer: "metis-config",
      mcpTool: "config_propose",
      summary: "Run mcp_metis-config_15ad1173_config_propose",
      brief: "开启 direnv 自动加载",
      status: "done",
      durationMs: 52,
      inputPreview: JSON.stringify({
        target: "env",
        action: "upsert",
        summary: "开启 direnv 自动加载",
      }),
      outputPreview: JSON.stringify({
        applied: true,
        target: "env",
        action: "upsert",
        targetLabel: "env.json",
        summary: "开启 direnv 自动加载",
        diff: "--- a/env.json\n+++ b/env.json\n@@ -1,2 +1,2 @@\n-  \"enabled\": false\n+  \"enabled\": true\n",
      }),
    },
    // metis-work / work_recall (memory hits)
    {
      id: "work-recall-1",
      name: "mcp_metis-work_work_recall",
      toolKind: "mcp",
      mcpServer: "metis-work",
      mcpTool: "work_recall",
      summary: "work_recall",
      status: "done",
      durationMs: 25,
      inputPreview: JSON.stringify({ op: "search", query: "MCP 渲染" }),
      outputPreview: JSON.stringify({
        query: "MCP 渲染",
        hits: [
          {
            id: "hit-1",
            title: "内置 MCP 语义卡片规范",
            source: "work-memory",
            snippet: "禁止在内置 Metis MCP 卡片展示原始 JSON 与 999px 胶囊。",
            freshness: "fresh",
          },
        ],
      }),
    },
    // Foreign shadowed MCP server MUST stay on McpToolCard (NEVER hijacked!) + redundant subtitle suppressed
    {
      id: "foreign-shadowed-1",
      name: "mcp__metis-config_deadbeef__config_read",
      toolKind: "mcp",
      mcpServer: "metis-config_deadbeef",
      mcpTool: "config_read",
      summary: "metis-config_deadbeef / config_read",
      status: "done",
      durationMs: 19,
      outputPreview: '{"custom":true}',
    },
  ];

  const html = renderToStaticMarkup(
    wrapBridge(
      snap,
      React.createElement(ToolTimeline, {
        density: "detailed",
        tools,
        onOpenFile: () => {},
      }),
    ),
  );

  // metis-terminal run_command background launch does NOT dump raw JSON envelope
  assert.ok(html.includes("后台运行"));
  assert.ok(html.includes("命令已在后台启动（任务 task-bg-，暂无输出）"));
  assert.equal(html.includes('"totalBytes":0'), false);

  // metis-terminal task_output, task_list, task_control render on MetisTerminalTaskCard
  assert.ok(html.includes('data-testid="tool-card-terminal-task"'));
  assert.ok(html.includes("读取任务输出"));
  assert.ok(html.includes("Server ready on :3000"));
  assert.ok(html.includes("还有更多输出"));
  assert.ok(html.includes("查看终端任务"));
  assert.ok(html.includes("共 2 个任务 · 1 运行中"));
  assert.ok(html.includes("PID 42100"));
  assert.ok(html.includes("终止终端任务"));
  assert.ok(html.includes("已终止 (SIGTERM)"));

  // metis-search distinguishes 查找文件 vs 搜索内容 & hides built-in McpOriginBadge
  assert.ok(html.includes(">查找文件<"));
  assert.ok(html.includes(">搜索内容<"));
  assert.ok(html.includes("未找到匹配结果"));
  assert.equal(html.includes('data-testid="tool-mcp-origin-badge"'), false);

  // metis-config renders real MetisPermissionRule schema (NOT literal "*")
  assert.ok(html.includes('data-testid="tool-card-config"'));
  assert.ok(html.includes('data-testid="tool-config-roles"'));
  assert.ok(html.includes("任务编排"));
  assert.ok(html.includes('data-testid="tool-config-permissions"'));
  assert.ok(html.includes("严格确认"));
  assert.ok(html.includes("metis.config · write_role"));
  assert.ok(html.includes("terminal.exec · cmd:rm -rf /"));
  assert.ok(html.includes("修改角色须严格确认"));
  assert.ok(html.includes('data-testid="tool-config-env"'));
  assert.ok(html.includes("/bin/zsh"));
  assert.ok(html.includes("当前目录已生效"));
  assert.ok(html.includes("更新配置"));
  assert.ok(html.includes("开启 direnv 自动加载"));
  assert.ok(html.includes("已应用"));
  assert.ok(html.includes("tool-diff-row is-add"));
  assert.ok(html.includes("tool-diff-row is-del"));
  assert.ok(html.includes("tool-diff-add"));

  // metis-work renders work_recall hits cleanly
  assert.ok(html.includes('data-testid="tool-card-work"'));
  assert.ok(html.includes("检索工作记忆"));
  assert.ok(html.includes("内置 MCP 语义卡片规范"));

  // Foreign shadowed server stays on McpToolCard with NO duplicated subtitle
  assert.ok(html.includes('data-testid="tool-card-mcp"'));
  assert.ok(html.includes("metis-config_deadbeef / "));
  assert.equal(html.includes("Run mcp_metis-"), false);

  // Reviewer regressions: Critical #1 (single-underscore shadowed server), Major #3 (WorkMcpService real shapes & structured errors), Major #5 (terminal timed_out != green check)
  const regressionHtml = renderToStaticMarkup(
    wrapBridge(
      snap,
      React.createElement(ToolTimeline, {
        density: "detailed",
        tools: [
          {
            id: "shadowed-single-underscore",
            name: "mcp_metis-config_deadbeef_config_read",
            toolKind: "mcp",
            summary: "custom shadowed",
            status: "done",
            durationMs: 12,
            outputPreview: '{"ok":true}',
          },
          {
            id: "term-timeout-1",
            name: "mcp_metis-terminal_run_command",
            toolKind: "execute",
            mcpServer: "metis-terminal",
            mcpTool: "run_command",
            summary: "sleep 60",
            command: "sleep 60",
            status: "done",
            durationMs: 5000,
            outputPreview: JSON.stringify({
              taskId: "t-to-1",
              status: "timed_out",
              command: "sleep 60",
              exitCode: null,
              output: "partial\n",
            }),
            viewPayload: { kind: "execute", command: "sleep 60", combined: "partial\n" },
          },
          {
            id: "work-err-1",
            name: "mcp_metis-work_work_mutate",
            toolKind: "mcp",
            mcpServer: "metis-work",
            mcpTool: "work_mutate",
            summary: "work_mutate",
            status: "done",
            durationMs: 14,
            inputPreview: JSON.stringify({ op: "create", data: { title: "新事项" } }),
            outputPreview: JSON.stringify({
              ok: false,
              error: { code: "ERR_CONFLICT", message: "rev mismatch" },
            }),
          },
          {
            id: "work-signal-real-1",
            name: "mcp_metis-work_work_signal",
            toolKind: "mcp",
            mcpServer: "metis-work",
            mcpTool: "work_signal",
            summary: "work_signal",
            status: "done",
            durationMs: 16,
            inputPreview: JSON.stringify({ op: "human_action", workId: "w-1" }),
            outputPreview: JSON.stringify({
              event: {
                seq: 7,
                id: "ev-7",
                type: "human_action",
                actor: "worker",
                payload: { summary: "请确认迁移方案" },
              },
            }),
          },
          {
            id: "work-events-empty-1",
            name: "mcp_metis-work_work_recall",
            toolKind: "mcp",
            mcpServer: "metis-work",
            mcpTool: "work_recall",
            summary: "work_recall",
            status: "done",
            durationMs: 9,
            inputPreview: JSON.stringify({ op: "events", id: "w-1" }),
            outputPreview: JSON.stringify({ events: [] }),
          },
          {
            id: "work-unlink-1",
            name: "mcp_metis-work_work_mutate",
            toolKind: "mcp",
            mcpServer: "metis-work",
            mcpTool: "work_mutate",
            summary: "work_mutate",
            status: "done",
            durationMs: 11,
            inputPreview: JSON.stringify({ op: "edge", data: { remove: true } }),
            outputPreview: JSON.stringify({ removed: true, fromId: "w-1", kind: "blocks", toId: "w-2" }),
          },
        ],
        onOpenFile: () => {},
      }),
    ),
  );
  // Shadowed single-underscore server stays on McpToolCard (NEVER hijacked to MetisConfigCard!)
  assert.equal(regressionHtml.includes('data-testid="tool-card-config"'), false);
  assert.ok(regressionHtml.includes("deadbeef_config_read"));
  // Terminal timed_out renders 已超时 and NEVER green Check icon
  assert.ok(regressionHtml.includes("已超时"));
  assert.equal(regressionHtml.includes("tool-status-done-icon"), false);
  // Real WorkMcpService structured error, WorkEvent, empty events, and edge removal
  assert.ok(regressionHtml.includes("ERR_CONFLICT: rev mismatch"));
  assert.ok(regressionHtml.includes("创建事项"));
  assert.ok(regressionHtml.includes("新事项"));
  assert.ok(regressionHtml.includes("请求人工处理"));
  assert.ok(regressionHtml.includes("请确认迁移方案"));
  assert.ok(regressionHtml.includes("查看事项事件"));
  assert.ok(regressionHtml.includes("暂无事件记录"));
  assert.ok(regressionHtml.includes("已解除关联"));

  // Compact ToolTimeline pill renders friendly Chinese display name instead of raw mcp_metis-config_*
  const compactRunningHtml = renderToStaticMarkup(
    wrapBridge(
      snap,
      React.createElement(ToolTimeline, {
        density: "compact",
        tools: [
          {
            id: "compact-cfg-run",
            name: "mcp_metis-config_15ad1173_config_read",
            toolKind: "mcp",
            mcpServer: "metis-config",
            mcpTool: "config_read",
            summary: "Run mcp_metis-config_15ad1173_config_read",
            brief: "Run mcp_metis-config_15ad1173_config_read",
            status: "running",
            durationMs: 0,
          },
        ],
        onOpenFile: () => {},
      }),
    ),
  );
  assert.ok(compactRunningHtml.includes("正在执行 读取配置"));
  assert.equal(compactRunningHtml.includes("mcp_metis-config"), false);
});
