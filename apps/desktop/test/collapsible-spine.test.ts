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
  computeCollapseScrollTop,
  findScrollContainer,
  isHeaderStuck,
  resolveHeaderClickAction,
} = await import("../renderer/components/CollapsibleSpineBlock.tsx");
const {
  CompactTraceGroup,
  ReasoningBlockView,
  SystemContextRow,
} = await import("../renderer/components/AssistantBlocks.tsx");
const {
  DiffToolCard,
  ReadToolView,
  SubagentDelegationBlock,
  TerminalToolCard,
} = await import("../renderer/components/ToolCallCards.tsx");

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

function assertHasInteractiveCollapseRail(html: string, label: string): void {
  const railMatch =
    /<button\b[^>]*class="[^"]*\bspine-collapse-rail\b[^"]*"[^>]*>/.exec(html);
  assert.ok(railMatch, `${label}: expected .spine-collapse-rail <button>`);
  const tag = railMatch[0];
  assert.ok(tag.includes('type="button"'), `${label}: rail must be type="button"`);
  assert.ok(tag.includes("aria-label="), `${label}: rail must have aria-label`);
  assert.ok(tag.includes("title="), `${label}: rail must have title`);
}

function assertNoNestedButtons(html: string, label: string): void {
  const re = /<(\/?)button\b/g;
  let depth = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    if (m[1] === "/") {
      depth -= 1;
    } else {
      depth += 1;
      assert.ok(
        depth <= 1,
        `${label}: detected nested <button> inside <button> (depth=${depth})`,
      );
    }
  }
  assert.equal(depth, 0, `${label}: unbalanced <button> tags`);
}

test("isHeaderStuck and resolveHeaderClickAction enforce two-step sticky scroll-to-top -> collapse model", () => {
  // At or below scrollport top (within 2px tolerance) -> NOT stuck
  assert.equal(isHeaderStuck(40, 40), false);
  assert.equal(isHeaderStuck(38.5, 40), false);
  assert.equal(isHeaderStuck(120, 40), false);

  // Scrolled above scrollport top beyond 2px tolerance -> stuck
  assert.equal(isHeaderStuck(37.9, 40), true);
  assert.equal(isHeaderStuck(-200, 40), true);

  // Respects non-zero stickyTopOffset
  assert.equal(isHeaderStuck(50, 40, 12), false);
  assert.equal(isHeaderStuck(49.5, 40, 12), true);

  // Action resolution
  assert.equal(resolveHeaderClickAction({ open: false, stuck: false }), "expand");
  assert.equal(resolveHeaderClickAction({ open: false, stuck: true }), "expand");
  assert.equal(
    resolveHeaderClickAction({ open: true, stuck: true }),
    "scroll-top",
  );
  assert.equal(
    resolveHeaderClickAction({ open: true, stuck: false }),
    "collapse",
  );
});

test("computeCollapseScrollTop anchors both above-viewport and in-viewport collapses with clamping", () => {
  // 1. Scrolled past top (wasAboveViewport = true): lands collapsed header cleanly at scrollerTop + topPadding (12px)
  const aboveTarget = computeCollapseScrollTop({
    currentScrollTop: 1200,
    preCollapseHeaderTop: 50,
    postCollapseHeaderTop: -350,
    scrollerTop: 50,
    wasAboveViewport: true,
    topPadding: 12,
    maxScrollTop: 2000,
  });
  // Desired headerTop = 50 + 12 = 62 -> delta = -350 - 62 = -412 -> 1200 - 412 = 788
  assert.equal(aboveTarget, 788);

  // 2. Above-viewport collapse clamped at 0 when block is near top of thread
  const clampedLow = computeCollapseScrollTop({
    currentScrollTop: 100,
    preCollapseHeaderTop: 40,
    postCollapseHeaderTop: -200,
    scrollerTop: 40,
    wasAboveViewport: true,
    topPadding: 12,
    maxScrollTop: 800,
  });
  assert.equal(clampedLow, 0);

  // 3. In-viewport collapse (wasAboveViewport = false): preserves preCollapseHeaderTop with zero jump
  const inViewExact = computeCollapseScrollTop({
    currentScrollTop: 500,
    preCollapseHeaderTop: 180,
    postCollapseHeaderTop: 180,
    scrollerTop: 40,
    wasAboveViewport: false,
    maxScrollTop: 1200,
  });
  assert.equal(inViewExact, 500);

  // 4. In-viewport collapse with post-collapse layout shift: compensates exact delta
  const inViewCompensated = computeCollapseScrollTop({
    currentScrollTop: 500,
    preCollapseHeaderTop: 180,
    postCollapseHeaderTop: 215,
    scrollerTop: 40,
    wasAboveViewport: false,
    maxScrollTop: 1200,
  });
  assert.equal(inViewCompensated, 535);

  // 5. Clamping at maxScrollTop when collapsing near bottom of document
  const clampedHigh = computeCollapseScrollTop({
    currentScrollTop: 400,
    preCollapseHeaderTop: 180,
    postCollapseHeaderTop: 500,
    scrollerTop: 40,
    wasAboveViewport: false,
    maxScrollTop: 450,
  });
  assert.equal(clampedHigh, 450);

  // 6. Non-finite inputs fail safely
  assert.equal(
    computeCollapseScrollTop({
      currentScrollTop: 240,
      preCollapseHeaderTop: Number.NaN,
      postCollapseHeaderTop: 100,
      scrollerTop: 40,
      wasAboveViewport: false,
    }),
    240,
  );
});

test("findScrollContainer resolves .thread-scroll and .bridge-copilot-stream without hardcoding one pane", () => {
  const makeNode = (classes: string[], parentElement: unknown = null) => ({
    classList: {
      contains: (cls: string) => classes.includes(cls),
    },
    parentElement,
  });

  const threadScroller = makeNode(["thread-scroll"]);
  const threadChild = makeNode(["spine-collapsible"], makeNode(["thread-column"], threadScroller));
  assert.equal(
    findScrollContainer(threadChild as unknown as HTMLElement),
    threadScroller as unknown as HTMLElement,
  );

  const copilotScroller = makeNode(["bridge-copilot-stream"]);
  const copilotChild = makeNode(
    ["spine-collapsible"],
    makeNode(["bridge-copilot-messages"], copilotScroller),
  );
  assert.equal(
    findScrollContainer(copilotChild as unknown as HTMLElement),
    copilotScroller as unknown as HTMLElement,
  );

  assert.equal(findScrollContainer(null), null);
});

test("All collapsible execution processes and tool views render interactive left collapse rail, preserve data-stream-disclosure, and disable inner stickiness when nested", () => {
  const noop = () => {};

  const readTool: ToolCallItem = {
    id: "tool-read-1",
    name: "read_file",
    toolKind: "read",
    summary: "src/app.ts",
    status: "done",
    durationMs: 120,
    viewPayload: {
      kind: "read",
      path: "src/app.ts",
      startLine: 1,
      endLine: 4,
      content: "export const ok = true;\n",
    },
  };

  const diffTool: ToolCallItem = {
    id: "tool-diff-1",
    name: "edit_file",
    toolKind: "edit",
    summary: "src/app.ts",
    status: "done",
    durationMs: 240,
    viewPayload: {
      kind: "edit",
      path: "src/app.ts",
      before: "const a = 1;\n",
      after: "const a = 2;\n",
      added: 1,
      removed: 1,
    },
  };

  const terminalTool: ToolCallItem = {
    id: "tool-term-1",
    name: "run_command",
    toolKind: "execute",
    brief: "运行测试",
    command: "pnpm test",
    summary: "pnpm test",
    status: "done",
    exitCode: 0,
    durationMs: 900,
    viewPayload: {
      kind: "execute",
      brief: "运行测试",
      command: "pnpm test",
      stdout: "ok 1\n",
      exitCode: 0,
    },
  };

  const subagentTool: ToolCallItem = {
    id: "tool-sub-1",
    name: "invoke_subagent",
    toolKind: "subagent",
    summary: "Code Reviewer",
    status: "done",
    durationMs: 1400,
    delegatedChildSessionId: "child-1",
    outputPreview: "Review complete.",
  };

  const cases: Array<{ readonly name: string; readonly html: string }> = [
    {
      name: "ReasoningBlockView",
      html: renderToStaticMarkup(
        React.createElement(ReasoningBlockView, {
          text: "First analyze the scroll anchor invariant.",
          reasoningTokens: 420,
          density: "standard",
          defaultOpen: true,
        }),
      ),
    },
    {
      name: "SystemContextRow",
      html: renderToStaticMarkup(
        React.createElement(SystemContextRow, {
          note: { label: "系统上下文 · 规则", detail: "AGENTS.md loaded" },
          density: "standard",
          defaultOpen: true,
        }),
      ),
    },
    {
      name: "TerminalToolCard",
      html: renderToStaticMarkup(
        React.createElement(TerminalToolCard, {
          tool: terminalTool,
          isExpanded: true,
          onToggle: noop,
        }),
      ),
    },
    {
      name: "ReadToolView",
      html: renderToStaticMarkup(
        React.createElement(ReadToolView, {
          tool: readTool,
          isExpanded: true,
          onToggle: noop,
          onOpenFile: noop,
        }),
      ),
    },
    {
      name: "DiffToolCard",
      html: renderToStaticMarkup(
        React.createElement(DiffToolCard, {
          tool: diffTool,
          resolvedKind: "edit",
          isExpanded: true,
          onToggle: noop,
          onOpenFile: noop,
        }),
      ),
    },
    {
      name: "SubagentDelegationBlock",
      html: renderToStaticMarkup(
        React.createElement(SubagentDelegationBlock, {
          tool: subagentTool,
          matchedSubagent: { id: "child-1", label: "Code Reviewer" },
          isExpanded: true,
          onToggle: noop,
          onOpenSubagentSession: noop,
        }),
      ),
    },
  ];

  for (const item of cases) {
    assertHasInteractiveCollapseRail(item.html, item.name);
    assertNoNestedButtons(item.html, item.name);
    assert.ok(
      item.html.includes('data-stream-disclosure="true"'),
      `${item.name}: must preserve data-stream-disclosure="true"`,
    );
    assert.ok(
      item.html.includes('data-stream-nav-item="true"'),
      `${item.name}: must preserve data-stream-nav-item="true"`,
    );
    assert.ok(
      item.html.includes('class="spine-chevron-btn"'),
      `${item.name}: expanded view must include one-click .spine-chevron-btn`,
    );
    assert.ok(
      item.html.includes('data-spine-sticky="true"'),
      `${item.name}: top-level expanded block must enable sticky header`,
    );
  }

  // Collapsed card omits collapse rail and sticky marker
  const collapsedTerminalHtml = renderToStaticMarkup(
    React.createElement(TerminalToolCard, {
      tool: terminalTool,
      isExpanded: false,
      onToggle: noop,
    }),
  );
  assert.equal(collapsedTerminalHtml.includes("spine-collapse-rail"), false);
  assert.equal(collapsedTerminalHtml.includes("spine-chevron-btn"), false);
  assert.equal(collapsedTerminalHtml.includes('data-spine-sticky="true"'), false);
  assert.ok(collapsedTerminalHtml.includes('data-stream-disclosure="true"'));

  // Nested blocks inside CompactTraceGroup disable inner stickiness so headers never collide at top: 0
  const nestedErrorTool: ToolCallItem = {
    ...terminalTool,
    id: "tool-term-err",
    status: "error",
    exitCode: 1,
  };
  const compactTraceHtml = renderToStaticMarkup(
    wrapBridge(
      null,
      React.createElement(CompactTraceGroup, {
        blocks: [
          { kind: "reasoning", text: "Checking build logs..." },
          { kind: "tools", tools: [nestedErrorTool] },
        ],
        density: "compact",
        open: true,
        onToggle: noop,
      }),
    ),
  );

  assertHasInteractiveCollapseRail(compactTraceHtml, "CompactTraceGroup");
  assertNoNestedButtons(compactTraceHtml, "CompactTraceGroup");
  // Exactly ONE sticky header (the outer CompactTraceGroup at depth=0); inner blocks are depth=1 and non-sticky
  const stickyMatches = compactTraceHtml.match(/data-spine-sticky="true"/g) ?? [];
  assert.equal(
    stickyMatches.length,
    1,
    "Only outer CompactTraceGroup should be sticky; nested blocks must disable stickiness",
  );
  assert.ok(
    compactTraceHtml.includes('data-spine-depth="0"'),
    "Outer CompactTraceGroup must render at depth 0",
  );
  assert.ok(
    compactTraceHtml.includes('data-spine-depth="1"'),
    "Nested blocks inside CompactTraceGroup must render at depth 1",
  );
  assert.ok(
    compactTraceHtml.includes('data-testid="tool-card-terminal"'),
    "Nested error tool card inside CompactTraceGroup should render expanded",
  );
});

test("stream.css and work-view.css enforce opaque sticky layering, top: 0, surface tokens, and zero negative sticky offsets", () => {
  const streamCssPath = fileURLToPath(
    new URL("../renderer/styles/stream.css", import.meta.url),
  );
  const workViewCssPath = fileURLToPath(
    new URL("../renderer/styles/work-view.css", import.meta.url),
  );
  const streamCss = readFileSync(streamCssPath, "utf8");
  const workViewCss = readFileSync(workViewCssPath, "utf8");

  // 1. No broken negative sticky top offset remains anywhere
  assert.equal(
    streamCss.includes("top: calc(-1 * var(--thread-scroll-pad-top))"),
    false,
    "stream.css must not use negative sticky top offset",
  );
  assert.equal(
    workViewCss.includes("top: calc(-1 * var(--thread-scroll-pad-top))"),
    false,
    "work-view.css must not use negative sticky top offset",
  );

  // 2. Both scroll surfaces define --metis-stream-surface
  assert.ok(
    streamCss.includes("--metis-stream-surface: var(--metis-bg-canvas);"),
    "stream.css must define --metis-stream-surface on .thread-scroll",
  );
  assert.ok(
    workViewCss.includes("--metis-stream-surface: var(--metis-bg-chrome);"),
    "work-view.css must define --metis-stream-surface on .bridge-copilot-stream",
  );

  // 3. Parse rules and validate .spine-header.is-sticky + hover rules
  const getRulesMatching = (css: string, predicate: (selector: string) => boolean) => {
    const out: Array<{ selector: string; body: string }> = [];
    const re = /([^{}]+)\{([^{}]*)\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(css)) !== null) {
      const selector = (m[1] ?? "").trim();
      const body = m[2] ?? "";
      if (predicate(selector)) out.push({ selector, body });
    }
    return out;
  };

  const stickyBaseRules = getRulesMatching(
    streamCss,
    (sel) => sel === ".spine-header.is-sticky",
  );
  assert.equal(stickyBaseRules.length, 1);
  const stickyBody = stickyBaseRules[0]!.body;
  assert.ok(stickyBody.includes("position: sticky;"));
  assert.ok(stickyBody.includes("top: 0;"));
  assert.ok(stickyBody.includes("z-index: 8;"));
  assert.ok(stickyBody.includes("isolation: isolate;"));
  assert.ok(stickyBody.includes("var(--metis-stream-surface"));

  // 4. No sticky header hover rule uses `transparent` in color-mix()
  const stickyHoverRules = getRulesMatching(
    streamCss,
    (sel) =>
      sel.includes(":hover") &&
      (sel.includes("is-sticky") ||
        sel.includes("sticky-head") ||
        sel.includes("reasoning-head-sticky") ||
        sel.includes("sys-ctx-head")),
  );
  assert.ok(stickyHoverRules.length > 0, "expected sticky header hover rule");
  for (const rule of stickyHoverRules) {
    assert.equal(
      /color-mix\([^)]*transparent/.test(rule.body),
      false,
      `Sticky hover rule "${rule.selector}" must never mix with transparent`,
    );
  }

  // 5. Left collapse rail & reduced-motion support present
  assert.ok(streamCss.includes(".spine-collapse-rail"));
  assert.ok(streamCss.includes(".spine-header.is-collapse-located"));
});
