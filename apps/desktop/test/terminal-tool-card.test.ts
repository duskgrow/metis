import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { DesktopSnapshot, ToolCallItem } from "../renderer/bridge/types.ts";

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
const {
  DiffToolCard,
  TerminalToolCard,
  formatLiveToolDuration,
} = await import("../renderer/components/ToolCallCards.tsx");
const { AssistantBlocks } = await import(
  "../renderer/components/AssistantBlocks.tsx"
);
const { ToolTimeline } = await import(
  "../renderer/components/ToolTimeline.tsx"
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

test("TerminalToolCard with brief shows prose brief in collapsed header (no $ prefix) and full untruncated command in expanded body", () => {
  const command =
    "corepack pnpm --filter @metis/desktop test --test-name-pattern='terminal'";
  const tool: ToolCallItem = {
    id: "exec-brief-1",
    name: "run_command",
    toolKind: "execute",
    brief: "运行桌面端终端卡片回归测试",
    command,
    summary: command,
    status: "done",
    exitCode: 0,
    durationMs: 1420,
    viewPayload: {
      kind: "execute",
      brief: "运行桌面端终端卡片回归测试",
      command,
      cwd: "/work/metis",
      stdout: "ok 1 - passed\n",
      exitCode: 0,
    },
  };

  const collapsedHtml = renderToStaticMarkup(
    React.createElement(TerminalToolCard, {
      tool,
      isExpanded: false,
      onToggle: () => {},
    }),
  );

  assert.ok(collapsedHtml.includes('data-testid="tool-terminal-brief"'));
  assert.ok(collapsedHtml.includes("运行桌面端终端卡片回归测试"));
  assert.equal(collapsedHtml.includes('data-testid="tool-terminal-cmd"'), false);
  assert.equal(collapsedHtml.includes("tool-terminal-prompt"), false);
  assert.equal(
    collapsedHtml.includes('data-testid="tool-terminal-full-command"'),
    false,
  );
  // Hover title preserves the full command for quick inspection
  assert.ok(collapsedHtml.includes(`title="${command.replace(/'/g, "&#x27;")}"`));

  const expandedHtml = renderToStaticMarkup(
    React.createElement(TerminalToolCard, {
      tool,
      isExpanded: true,
      onToggle: () => {},
    }),
  );

  assert.ok(expandedHtml.includes('data-testid="tool-terminal-brief"'));
  assert.ok(expandedHtml.includes('data-testid="tool-terminal-full-command"'));
  assert.ok(
    expandedHtml.includes(
      `<pre class="tool-terminal-command-pre">${command.replace(/'/g, "&#x27;")}</pre>`,
    ),
  );
  assert.ok(expandedHtml.includes("/work/metis"));
  assert.ok(expandedHtml.includes("复制命令"));
  assert.ok(expandedHtml.includes("复制输出"));
  assert.ok(expandedHtml.includes("ok 1 - passed"));
});

test("TerminalToolCard without brief (or with command-duplicate brief) falls back to $ command in header and shows full command when expanded", () => {
  const command = "git status --short --branch";
  const toolWithoutBrief: ToolCallItem = {
    id: "exec-nobrief-1",
    name: "bash",
    toolKind: "execute",
    command,
    summary: command,
    status: "done",
    exitCode: 0,
    durationMs: 85,
    outputPreview: "## main\n M apps/desktop/renderer/components/ToolCallCards.tsx",
  };

  const collapsedHtml = renderToStaticMarkup(
    React.createElement(TerminalToolCard, {
      tool: toolWithoutBrief,
      isExpanded: false,
      onToggle: () => {},
    }),
  );

  assert.ok(collapsedHtml.includes('data-testid="tool-terminal-cmd"'));
  assert.ok(collapsedHtml.includes('<span class="tool-terminal-prompt">$</span>'));
  assert.ok(collapsedHtml.includes(command));
  assert.equal(collapsedHtml.includes('data-testid="tool-terminal-brief"'), false);

  const expandedHtml = renderToStaticMarkup(
    React.createElement(TerminalToolCard, {
      tool: toolWithoutBrief,
      isExpanded: true,
      onToggle: () => {},
    }),
  );

  assert.ok(expandedHtml.includes('data-testid="tool-terminal-full-command"'));
  assert.ok(
    expandedHtml.includes(`<pre class="tool-terminal-command-pre">${command}</pre>`),
  );

  // Duplicate brief identical to command must not masquerade as prose brief
  const duplicateBriefHtml = renderToStaticMarkup(
    React.createElement(TerminalToolCard, {
      tool: {
        ...toolWithoutBrief,
        id: "exec-dup-brief",
        brief: command,
      },
      isExpanded: false,
      onToggle: () => {},
    }),
  );
  assert.equal(
    duplicateBriefHtml.includes('data-testid="tool-terminal-brief"'),
    false,
  );
  assert.ok(duplicateBriefHtml.includes('data-testid="tool-terminal-cmd"'));
});

test("TerminalToolCard and DiffToolCard immediately render real elapsed time from startedAtMs instead of resetting to 0.0s", () => {
  const nowMs = 1_750_000_100_000;
  const runningExec: ToolCallItem = {
    id: "exec-running-1",
    name: "bash",
    toolKind: "execute",
    brief: "执行全量集成测试",
    command: "corepack pnpm run ci",
    summary: "corepack pnpm run ci",
    status: "running",
    durationMs: 0,
    startedAtMs: nowMs - 18_500,
    outputTail: "Running suite...",
  };

  const deterministicHtml = renderToStaticMarkup(
    React.createElement(TerminalToolCard, {
      tool: runningExec,
      isExpanded: true,
      onToggle: () => {},
      now: () => nowMs,
    }),
  );
  assert.ok(
    deterministicHtml.includes('data-testid="tool-live-timer">18.5s</span>'),
    `expected immediate 18.5s live timer, got: ${deterministicHtml}`,
  );
  assert.equal(deterministicHtml.includes(">0.0s<"), false);

  // Verify real wall-clock Date.now() default path too (e.g. re-mounting after collapse)
  const realClockExec: ToolCallItem = {
    ...runningExec,
    id: "exec-running-real-clock",
    startedAtMs: Date.now() - 18_500,
  };
  const realClockHtml = renderToStaticMarkup(
    React.createElement(TerminalToolCard, {
      tool: realClockExec,
      isExpanded: true,
      onToggle: () => {},
    }),
  );
  const timerMatch = /data-testid="tool-live-timer">(\d+(?:\.\d+)?)s<\/span>/.exec(
    realClockHtml,
  );
  assert.ok(timerMatch, `expected live timer readout in ${realClockHtml}`);
  const parsedSec = Number.parseFloat(timerMatch[1] ?? "0");
  assert.ok(parsedSec >= 18, `expected >= 18s, got ${parsedSec}s`);

  // Minute+ durations switch cleanly to compact minute format via formatDurationMs
  assert.equal(formatLiveToolDuration(0), "0.0s");
  assert.equal(formatLiveToolDuration(18_500), "18.5s");
  assert.equal(formatLiveToolDuration(125_000), "2m 5s");

  const longRunningHtml = renderToStaticMarkup(
    React.createElement(TerminalToolCard, {
      tool: {
        ...runningExec,
        id: "exec-running-2m",
        startedAtMs: nowMs - 125_000,
      },
      isExpanded: false,
      onToggle: () => {},
      now: () => nowMs,
    }),
  );
  assert.ok(
    longRunningHtml.includes('data-testid="tool-live-timer">2m 5s</span>'),
  );

  // DiffToolCard also threads startedAtMs to LiveElapsedTimer
  const runningDiffHtml = renderToStaticMarkup(
    React.createElement(DiffToolCard, {
      tool: {
        id: "diff-running-1",
        name: "edit_file",
        toolKind: "edit",
        summary: "apps/desktop/renderer/App.tsx",
        status: "running",
        streaming: true,
        durationMs: 0,
        startedAtMs: Date.now() - 12_400,
        viewPayload: {
          kind: "edit",
          path: "apps/desktop/renderer/App.tsx",
          after: "export const ok = true;",
        },
      },
      resolvedKind: "edit",
      isExpanded: true,
      onToggle: () => {},
    }),
  );
  const diffTimerMatch =
    /data-testid="tool-live-timer">(\d+(?:\.\d+)?)s<\/span>/.exec(
      runningDiffHtml,
    );
  assert.ok(diffTimerMatch, "expected DiffToolCard live timer");
  assert.ok(Number.parseFloat(diffTimerMatch[1] ?? "0") >= 12);
});

test("Long multi-line and 200+ char commands render completely intact in expanded DOM with wrap CSS", () => {
  const longCommand = [
    "NODE_ENV=test corepack pnpm --filter @metis/desktop test \\",
    "  --test-name-pattern='very-long-integration-verification-pattern-that-exceeds-two-hundred-characters-easily-and-must-never-be-clipped-or-ellipsized-inside-the-expanded-terminal-body' \\",
    "  apps/desktop/test/terminal-tool-card.test.ts apps/desktop/test/tool-semantic-views.test.ts",
  ].join("\n");
  assert.ok(longCommand.length > 240);

  const html = renderToStaticMarkup(
    React.createElement(TerminalToolCard, {
      tool: {
        id: "exec-long-cmd",
        name: "bash",
        toolKind: "execute",
        brief: "运行长参数多行测试命令",
        command: longCommand,
        summary: "运行长参数多行测试命令",
        status: "done",
        exitCode: 0,
        durationMs: 340,
      },
      isExpanded: true,
      onToggle: () => {},
    }),
  );

  assert.ok(html.includes('data-testid="tool-terminal-full-command"'));
  assert.ok(
    html.includes(longCommand.replace(/'/g, "&#x27;")),
    "full multi-line 200+ char command must appear completely intact in expanded body",
  );

  const css = readFileSync(
    fileURLToPath(new URL("../renderer/styles/stream.css", import.meta.url)),
    "utf8",
  );
  const preRuleMatch = /\.tool-terminal-command-pre\s*\{([^}]*)\}/.exec(css);
  assert.ok(preRuleMatch, "expected .tool-terminal-command-pre CSS rule");
  const preRule = preRuleMatch[1] ?? "";
  assert.ok(preRule.includes("white-space: pre-wrap;"));
  assert.ok(preRule.includes("overflow-wrap: anywhere;"));
  assert.ok(preRule.includes("word-break: break-word;"));
});

test("CompactTraceGroup and ToolTimeline compact cue prefer tool.brief for running execute tools", () => {
  const runningExecTool: ToolCallItem = {
    id: "exec-cue-1",
    name: "run_command",
    toolKind: "execute",
    brief: "构建桌面端产物",
    command: "corepack pnpm --filter @metis/desktop build",
    summary: "corepack pnpm --filter @metis/desktop build",
    status: "running",
    durationMs: 0,
    startedAtMs: Date.now() - 4000,
  };

  const traceHtml = renderToStaticMarkup(
    wrapBridge(
      null,
      React.createElement(AssistantBlocks, {
        msg: {
          id: "m-cue-1",
          seq: 1,
          role: "assistant",
          content: "",
          timestamp: "12:00",
          streaming: true,
          blocks: [{ kind: "tools", tools: [runningExecTool] }],
        },
        density: "compact",
      }),
    ),
  );
  assert.ok(traceHtml.includes("正在执行 构建桌面端产物"));
  assert.equal(traceHtml.includes("正在执行 run_command"), false);

  const timelineHtml = renderToStaticMarkup(
    wrapBridge(
      null,
      React.createElement(ToolTimeline, {
        tools: [runningExecTool],
        density: "compact",
      }),
    ),
  );
  assert.ok(timelineHtml.includes("正在执行 构建桌面端产物"));
  assert.equal(timelineHtml.includes("正在执行 run_command"), false);
});

test("Retired duplicated timers and formatters delegate to shared SSOTs", () => {
  const convSrc = readFileSync(
    fileURLToPath(
      new URL("../renderer/components/ConversationPane.tsx", import.meta.url),
    ),
    "utf8",
  );
  assert.ok(convSrc.includes('from "./useLiveElapsedMs"'));
  assert.equal(convSrc.includes("nextElapsedTickDelayMs"), false);

  const statusSrc = readFileSync(
    fileURLToPath(
      new URL("../renderer/components/StreamStatusItems.tsx", import.meta.url),
    ),
    "utf8",
  );
  assert.ok(statusSrc.includes('from "@metis/client-core/presentation"'));
  assert.equal(statusSrc.includes("function formatCompactTokenCount"), false);
});
