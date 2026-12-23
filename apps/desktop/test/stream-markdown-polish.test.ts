import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { MetisPromptContentPart } from "@metis/protocol/runtime";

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

const { MarkdownBody, detectPrimaryTextLang } = await import(
  "../renderer/components/MarkdownBody.tsx"
);
const { preloadLanguage } = await import(
  "../renderer/components/code-surface/lezer-highlighter.ts"
);
const { UserMessageContentParts } = await import(
  "../renderer/components/UserMessageContentParts.tsx"
);
const { ConversationPane } = await import(
  "../renderer/components/ConversationPane.tsx"
);
const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { MetisBridgeProvider } = await import("../renderer/bridge/context.tsx");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");

function withMockWindow<T>(fn: () => T): T {
  const prev = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    location: { search: "", href: "http://localhost/" },
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  };
  try {
    return fn();
  } finally {
    if (prev === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prev;
    }
  }
}

test("detectPrimaryTextLang classifies English, Chinese, mixed code+Chinese, and mostly-English with 1 CJK symbol", () => {
  // Pure English
  assert.equal(
    detectPrimaryTextLang(
      "Please refactor the authentication middleware so retries respect exponential backoff.",
    ),
    "en",
  );
  assert.equal(detectPrimaryTextLang("LGTM, ready to ship."), "en");

  // Pure Chinese
  assert.equal(
    detectPrimaryTextLang("请帮我排查工作区同步卡顿的原因，并补充回归测试。"),
    "zh",
  );

  // Mixed Chinese prose + large English code fence + inline code paths
  const mixedWithCode = [
    "请检查 `apps/desktop/renderer/components/ConversationPane.tsx` 的实现：",
    "",
    "```typescript",
    "export function calculateMonotonicGap(density: string): number {",
    "  return density === 'compact' ? 12 : density === 'detailed' ? 24 : 20;",
    "}",
    "```",
    "",
    "顺便确认深浅色主题样式一致。",
  ].join("\n");
  assert.equal(detectPrimaryTextLang(mixedWithCode), "zh");

  // Unclosed streaming code fence after Chinese prose must stay "zh"
  assert.equal(
    detectPrimaryTextLang(
      "下面是核心代码：\n```rust\npub fn compute_something_very_long_in_english() -> usize {\n  let accumulator = 0;",
    ),
    "zh",
  );

  // Mixed Chinese + English technical terms (CJK ratio >= 8%)
  assert.equal(
    detectPrimaryTextLang(
      "使用 TypeScript 和 React 19 实现 Markdown 渲染，支持 Lezer 语法高亮。",
    ),
    "zh",
  );

  // Mostly-English with 1 CJK symbol / character (CJK ratio < 8%)
  assert.equal(
    detectPrimaryTextLang(
      "Please update the localized label 「注」 inside the markdown callout renderer so English prose uses tighter line-height.",
    ),
    "en",
  );
  assert.equal(
    detectPrimaryTextLang(
      "Fix the table header wrapping inside the stream component — see 「table」 for reference.",
    ),
    "en",
  );

  // Empty, whitespace, numeric, or code-only defaults safely to "zh"
  assert.equal(detectPrimaryTextLang(""), "zh");
  assert.equal(detectPrimaryTextLang("   \n\t "), "zh");
  assert.equal(detectPrimaryTextLang("12345"), "zh");
  assert.equal(
    detectPrimaryTextLang("```ts\nconst onlyCode = true;\n```"),
    "zh",
  );
});

test("MarkdownBody SSR renders all 5 GitHub Alerts / Callouts and preserves plain blockquotes", () => {
  const md = [
    "> [!NOTE]",
    "> Context note with `inline.ts` and **emphasis**.",
    "",
    "> [!TIP]",
    "> Use `corepack pnpm` for all workspace commands.",
    "",
    "> [!IMPORTANT]",
    ">",
    "> Persistent state lives exclusively under `METIS_HOME`.",
    "",
    "> [!WARNING]",
    "> Watch out for Windows NTFS junctions.",
    "",
    "> [!CAUTION]",
    "> Never force-push shared history.",
    "",
    "> Plain blockquote without alert marker.",
  ].join("\n");

  const html = renderToStaticMarkup(
    React.createElement(MarkdownBody, {
      content: md,
      onOpenFile: () => {},
    }),
  );

  const expectedAlerts: readonly [string, string][] = [
    ["note", "注记"],
    ["tip", "提示"],
    ["important", "重要"],
    ["warning", "警告"],
    ["caution", "注意"],
  ];
  for (const [kind, label] of expectedAlerts) {
    assert.ok(
      html.includes(`data-testid="md-callout-${kind}"`),
      `missing callout container for ${kind}`,
    );
    assert.ok(
      html.includes(`class="md-callout md-callout-${kind}"`),
      `missing callout class for ${kind}`,
    );
    assert.ok(
      html.includes(`<span>${label}</span>`),
      `missing localized label ${label} for ${kind}`,
    );
  }
  // Alert marker text itself must be stripped from the rendered body
  for (const marker of [
    "[!NOTE]",
    "[!TIP]",
    "[!IMPORTANT]",
    "[!WARNING]",
    "[!CAUTION]",
  ]) {
    assert.equal(
      html.includes(marker),
      false,
      `raw alert marker ${marker} must not leak into rendered callout`,
    );
  }
  assert.ok(html.includes("<strong>emphasis</strong>"));
  assert.ok(html.includes("Persistent state lives exclusively under"));
  assert.ok(
    html.includes("<blockquote>\n<p>Plain blockquote without alert marker.</p>\n</blockquote>") ||
      html.includes("<blockquote><p>Plain blockquote without alert marker.</p></blockquote>"),
  );
});

test("MarkdownBody SSR renders GFM task lists, deterministic CJK & Latin heading #id anchors, images, strikethrough, and selectable file-ref tokens", () => {
  const md = [
    "# 架构设计",
    "",
    "跳转到 [实现细节](#实现细节) 或 [Getting Started](#getting-started)。",
    "",
    "## Getting Started",
    "",
    "## 实现细节",
    "",
    "## 实现细节",
    "",
    "- [x] 完成 Lezer 统一高亮",
    "- [ ] 补充回归测试",
    "",
    "旧方案已 ~~废弃~~，详见 `apps/desktop/renderer/App.tsx:42`。",
    "",
    "![示例图](https://example.com/diagram.png)",
    "",
    "脚注引用[^1]。",
    "",
    "[^1]: 脚注说明内容。",
  ].join("\n");

  const html = renderToStaticMarkup(
    React.createElement(MarkdownBody, {
      content: md,
      onOpenFile: () => {},
    }),
  );

  // Heading #id anchors (CJK + Latin + deterministic deduplication)
  assert.ok(html.includes('<h1 id="架构设计">架构设计</h1>'));
  assert.ok(html.includes('<h2 id="getting-started">Getting Started</h2>'));
  assert.ok(html.includes('<h2 id="实现细节">实现细节</h2>'));
  assert.ok(html.includes('<h2 id="实现细节-2">实现细节</h2>'));
  // Footnote sr-only label id is preserved intact
  assert.ok(html.includes('id="footnote-label"'));

  // GFM task list structure
  assert.ok(html.includes('class="contains-task-list"'));
  assert.ok(html.includes('class="task-list-item"'));
  assert.match(html, /<input[^>]*type="checkbox"[^>]*checked=""/);

  // Strikethrough & image
  assert.ok(html.includes("<del>废弃</del>"));
  assert.ok(
    html.includes(
      '<img class="md-image" src="https://example.com/diagram.png" alt="示例图" loading="lazy"/>',
    ),
  );

  // Selectable clickable file-ref inline token
  assert.ok(
    html.includes(
      'class="md-inline-code md-inline-code-link mono" title="打开文件 apps/desktop/renderer/App.tsx:42" data-file-ref="apps/desktop/renderer/App.tsx" data-selectable="true"',
    ),
  );
});

test("MarkdownBody SSR highlights c++, rust, bash, and sql via unified Lezer highlighter (zero hljs / dangerouslySetInnerHTML), frames bare fences, and shows collapse toggle > 40 lines", async () => {
  await Promise.all([
    preloadLanguage("c++"),
    preloadLanguage("rust"),
    preloadLanguage("bash"),
    preloadLanguage("sql"),
  ]);

  const longCode = Array.from(
    { length: 45 },
    (_, i) => `const line_${i + 1}: number = ${i + 1};`,
  ).join("\n");
  await preloadLanguage("ts");

  const md = [
    "```c++",
    'int main() { return 0; } // <script>alert(1)</script>',
    "```",
    "",
    "```rust",
    'fn greet() -> &\'static str { "hello" }',
    "```",
    "",
    "```bash",
    'export MODE="release" # comment',
    "```",
    "",
    "```sql",
    "SELECT id, name FROM sessions WHERE active = 1;",
    "```",
    "",
    "```mermaid",
    "flowchart LR",
    "  A --> B",
    "```",
    "",
    "```",
    "bare fenced output",
    "```",
    "",
    "```ts",
    longCode,
    "```",
  ].join("\n");

  const html = renderToStaticMarkup(
    React.createElement(MarkdownBody, { content: md }),
  );

  // Zero highlight.js classes remain
  assert.equal(html.includes('class="hljs'), false);
  assert.equal(html.includes("hljs-"), false);

  // Unified Lezer .metis-syn-* semantic tokens are emitted across c++, rust, bash, sql
  assert.ok(html.includes('<span class="md-code-lang">c++</span>'));
  assert.ok(html.includes('data-language="C++"'));
  assert.ok(html.includes('<span class="md-code-lang">rust</span>'));
  assert.ok(html.includes('data-language="Rust"'));
  assert.ok(html.includes('<span class="md-code-lang">bash</span>'));
  assert.ok(html.includes('<span class="md-code-lang">sql</span>'));
  assert.ok(html.includes('class="metis-syn-keyword"'));
  assert.ok(html.includes('class="metis-syn-string"'));
  assert.ok(html.includes('class="metis-syn-comment"'));

  // XSS-safe text rendering (no raw <script> injection)
  assert.equal(html.includes("<script>alert(1)</script>"), false);
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));

  // Mermaid routing stays 100% intact
  assert.ok(html.includes('data-testid="mermaid-diagram"'));
  assert.ok(html.includes('data-diagram-type="flowchart"'));

  // Bare fenced code block framed identically with header, text label, wrap toggle, and copy button
  assert.ok(html.includes('<span class="md-code-lang">text</span>'));
  assert.ok(html.includes("bare fenced output"));
  assert.ok(html.includes('data-testid="md-code-wrap-toggle"'));
  assert.ok(html.includes('aria-label="复制代码块"'));

  // Collapse toggle appears ONLY on >40-line code block (exactly once in this doc)
  const collapseMatches = html.match(/data-testid="md-code-collapse-toggle"/g);
  assert.equal(collapseMatches?.length, 1);
});

test("UserMessageContentParts renders inline and block Markdown alongside inline creases without breaking inline flow", async () => {
  await preloadLanguage("ts");

  const parts: MetisPromptContentPart[] = [
    { type: "text", text: "请看 **重点** 和 `src/main.ts` " },
    {
      type: "file_ref",
      path: "src/app.ts",
      startLine: 10,
      endLine: 20,
    },
    {
      type: "text",
      text: " 帮我重构：\n\n- 保持 **零回归**\n- 补齐测试\n\n```ts\nexport const ok = true;\n```",
    },
  ];

  const html = renderToStaticMarkup(
    React.createElement(UserMessageContentParts, {
      parts,
      mediaByReceiptId: new Map(),
      onOpenFile: () => {},
    }),
  );

  // Part 0 stays inline (<span ...><span class="md-body md-body-compact md-body-inline">...)
  assert.ok(
    html.includes(
      '<span class="msg-user-part-text" data-testid="msg-user-part-text" data-part-index="0" data-part-type="text"><span class="md-body md-body-compact md-body-inline">',
    ),
  );
  assert.ok(html.includes("<strong>重点</strong>"));
  assert.ok(html.includes('data-file-ref="src/main.ts"'));

  // Inline crease stays in exact DOM order between part 0 and part 2
  const idx0 = html.indexOf('data-part-index="0" data-part-type="text"');
  const idx1 = html.indexOf('data-part-index="1" data-part-type="file_ref"');
  const idx2 = html.indexOf('data-part-index="2" data-part-type="text"');
  assert.ok(idx0 >= 0 && idx1 > idx0 && idx2 > idx1);

  // Part 2 keeps its first line inline right after the crease, then renders block list + highlighted code block
  assert.ok(html.includes("msg-user-part-text-flow"));
  assert.ok(html.includes("帮我重构："));
  assert.ok(html.includes("<ul>"));
  assert.ok(html.includes("<strong>零回归</strong>"));
  assert.ok(html.includes('class="md-code-block"'));
  assert.ok(html.includes('class="metis-syn-keyword">export</span>'));
});

test("ConversationPane attaches dynamic lang attributes, renders Markdown in legacy user cards, and uses monotonic detailed gap (24px)", () => {
  const session = {
    id: "sess-lang",
    title: "Lang Test",
    hostId: "local",
    hostName: "本机",
    isRemote: false,
    project: "metis",
    cwd: "/repo/metis",
    branch: "main",
    status: "idle" as const,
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
      contextTokens: "",
    },
  };

  const snap = buildInitialLiveSnapshot(
    [
      {
        id: "local",
        name: "本机",
        isLocal: true,
        status: "online",
        lifecycle: "active",
        endpoint: "local",
        projects: ["metis"],
        pendingCount: 0,
        runningCount: 0,
      },
    ],
    [session],
  );
  snap.defaultDensity = "detailed";
  snap.messagesBySession[session.id] = [
    {
      id: "u-en",
      seq: 1,
      role: "user",
      content: "Please check **Markdown** and `inline.ts` rendering.",
      timestamp: "10:00",
    },
    {
      id: "a-en",
      seq: 2,
      role: "assistant",
      content: "Everything renders cleanly in English prose.",
      timestamp: "10:01",
    },
    {
      id: "u-zh",
      seq: 3,
      role: "user",
      content: "请用中文总结本次改动。",
      timestamp: "10:02",
    },
    {
      id: "a-zh",
      seq: 4,
      role: "assistant",
      content: "已完成全部排版与代码高亮升级。",
      timestamp: "10:03",
    },
  ];

  const html = withMockWindow(() =>
    renderToStaticMarkup(
      React.createElement(
        MetisBridgeProvider,
        null,
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(ConversationPane, {
            snapshot: snap,
            session,
            sidebarOpen: true,
            onRenameSession: () => {},
            onArchiveToggle: () => {},
            onCreateSession: () => {},
            onSendPrompt: () => {},
            onStopRun: () => {},
            onResolveApproval: () => {},
            onAnswerQuestion: () => {},
            onReconnectHost: () => {},
            onOpenFile: () => {},
          }),
        ),
      ),
    ),
  );

  // Monotonic detailed gap (24px, not the old 16px bug)
  assert.ok(html.includes('style="gap:24px"'));

  // Dynamic lang="en" and lang="zh" attached on user and assistant turns
  assert.ok(
    html.includes('class="msg-user-card" lang="en" data-message-id="u-en"'),
  );
  assert.ok(
    html.includes('class="msg-assistant" lang="en" data-message-id="a-en"'),
  );
  assert.ok(
    html.includes('class="msg-user-card" lang="zh" data-message-id="u-zh"'),
  );
  assert.ok(
    html.includes('class="msg-assistant" lang="zh" data-message-id="a-zh"'),
  );

  // Legacy user message renders formatted Markdown instead of raw stars
  assert.ok(html.includes("<strong>Markdown</strong>"));
  assert.ok(html.includes('data-file-ref="inline.ts"'));
});

test("stream.css and composer.css enforce unified 720px measure, 46ic prose width, selectable file-ref button, callouts, task lists, and bilingual reasoning typography", () => {
  const streamCss = readFileSync(
    fileURLToPath(new URL("../renderer/styles/stream.css", import.meta.url)),
    "utf8",
  );
  const composerCss = readFileSync(
    fileURLToPath(new URL("../renderer/styles/composer.css", import.meta.url)),
    "utf8",
  );

  // Unified reading width & prose measure
  assert.match(composerCss, /\.thread-column\s*\{[^}]*max-width:\s*720px/);
  assert.match(streamCss, /max-width:\s*min\(100%,\s*46ic\)/);

  // No obsolete highlight.js rules remain in stream.css
  assert.equal(streamCss.includes(".hljs-"), false);

  // Selectable clickable inline file-ref token overrides button user-select: none
  assert.match(
    streamCss,
    /\.md-body button\.md-inline-code-link[\s\S]*?user-select:\s*text;/,
  );

  // Callouts, task lists, images, refined heading scale & bold weight 600
  assert.match(streamCss, /\.md-callout\s*\{/);
  assert.match(streamCss, /\.md-body \.contains-task-list\s*\{[^}]*list-style:\s*none/);
  assert.match(streamCss, /\.md-body img\s*\{[^}]*max-width:\s*100%/);
  assert.match(streamCss, /\.md-body strong,\s*\.md-body b\s*\{[^}]*font-weight:\s*600/);
  assert.match(streamCss, /\.md-table-wrap th\s*\{[^}]*white-space:\s*normal/);

  // Bilingual typography on .reasoning-body for Wave 3.3 Markdown reasoning
  assert.match(
    streamCss,
    /\.reasoning-body\s*\{[^}]*line-height:\s*1\.65[^}]*text-autospace:\s*normal/s,
  );

  // .msg-user-interleaved inherits line-height so compact density override applies cleanly
  assert.match(
    composerCss,
    /\.msg-user-interleaved\s*\{[^}]*line-height:\s*inherit/,
  );
  assert.match(
    streamCss,
    /\.thread-stage\[data-density="compact"\] \.msg-user-interleaved\s*\{[^}]*line-height:\s*1\.55/,
  );
});

test("detectPrimaryTextLang runs in linear time on pathological unclosed backticks and huge inputs (no ReDoS)", () => {
  const pathological = `prefix ${"`".repeat(50_000)} hello world`;
  const t0 = performance.now();
  const lang = detectPrimaryTextLang(pathological);
  const elapsedMs = performance.now() - t0;
  assert.equal(lang, "en");
  assert.equal(
    elapsedMs < 100,
    true,
    `Expected linear-time execution (<100ms), took ${elapsedMs.toFixed(1)}ms`,
  );

  // Huge 200 KB mixed input stays bounded and fast
  const huge = `${"请检查以下实现。".repeat(20_000)}`;
  const t1 = performance.now();
  assert.equal(detectPrimaryTextLang(huge), "zh");
  assert.equal(performance.now() - t1 < 100, true);
});
