import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  completeStreamingMarkdown,
  normalizeLatexDelimiters,
  stripInlineMarkdown,
} from "../renderer/components/markdown-preprocess.ts";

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

const {
  MarkdownBody,
  createMarkdownUrlTransform,
  markdownUrlTransform,
} = await import("../renderer/components/MarkdownBody.tsx");
const { ReasoningBlockView } = await import(
  "../renderer/components/AssistantBlocks.tsx"
);
const { CompactionDivider } = await import(
  "../renderer/components/StreamStatusItems.tsx"
);

function renderMd(
  content: string,
  props: Partial<React.ComponentProps<typeof MarkdownBody>> = {},
): string {
  return renderToStaticMarkup(
    React.createElement(MarkdownBody, { content, ...props }),
  );
}

test("MarkdownBody renders inline and display LaTeX via KaTeX across $, $$, \\(...\\), and \\[...\\]", () => {
  // 1. Inline $E=mc^2$
  const inlineDollar = renderMd("质能方程 $E=mc^2$ 成立。");
  assert.ok(inlineDollar.includes('class="katex"'));
  assert.ok(!inlineDollar.includes('class="katex-display"'));
  assert.ok(inlineDollar.includes("E=mc^2"));

  // 2. Display $$\int_0^1 x^2 dx$$ (single-line standalone promoted to display math)
  const singleLineBlock = renderMd("$$\\int_0^1 x^2 dx$$");
  assert.ok(singleLineBlock.includes('class="katex-display"'));
  assert.ok(singleLineBlock.includes("\\int_0^1 x^2 dx"));

  // 3. Inline \(a+b\)
  const inlineParen = renderMd("计算 \\(a+b\\) 的结果。");
  assert.ok(inlineParen.includes('class="katex"'));
  assert.ok(!inlineParen.includes('class="katex-display"'));
  assert.ok(inlineParen.includes("a+b"));

  // 4. Display \[\sum_{i=1}^n i\] (single-line & multi-line & inside list/blockquote)
  const displayBracket = renderMd("\\[\\sum_{i=1}^n i\\]");
  assert.ok(displayBracket.includes('class="katex-display"'));
  assert.ok(displayBracket.includes("\\sum_{i=1}^n i"));

  const multiLineBracket = renderMd(
    [
      "推导步骤：",
      "\\[",
      "\\begin{aligned}",
      "a &= b \\\\[4pt]",
      "c &= d",
      "\\end{aligned}",
      "\\]",
      "其中 $a > 0$。",
    ].join("\n"),
  );
  assert.ok(multiLineBracket.includes('class="katex-display"'));
  assert.ok(multiLineBracket.includes('class="katex"'));
  assert.ok(multiLineBracket.includes("<p>其中 "));

  const listAndQuote = renderMd(
    [
      "- 列表公式：\\[a^2 + b^2 = c^2\\]",
      "",
      "> \\[",
      "> e^{i\\pi} + 1 = 0",
      "> \\]",
    ].join("\n"),
  );
  assert.equal(listAndQuote.match(/katex-display/g)?.length, 2);
  assert.ok(listAndQuote.includes("<li>"));
  assert.ok(listAndQuote.includes("<blockquote>"));

  // 5. Compact mode also renders LaTeX without breaking multi-line display math
  const compactHtml = renderMd("行内 \\(x^2\\)\n$$\ny = mx + b\n$$", {
    compact: true,
  });
  assert.ok(compactHtml.includes('class="katex-display"'));
  assert.ok(compactHtml.includes("x^2"));
});

test("normalizeLatexDelimiters leaves fenced code blocks, inline code spans, URLs, and escaped delimiters untouched", () => {
  const md = [
    "Inline code `\\(x\\)` and ``\\[y\\]`` and `$5 and $10` stay verbatim.",
    "",
    "```latex",
    "\\[",
    "x + y",
    "\\]",
    "\\(a + b\\)",
    "```",
    "",
    "~~~text",
    "\\[",
    "tilde fence",
    "\\]",
    "~~~",
    "",
    "````markdown",
    "```",
    "\\(nested 4-backtick\\)",
    "```",
    "````",
    "",
    "Escaped \\\\[not math] and \\\\(not math) and [url](https://example.com/$1/$2).",
  ].join("\n");

  const normalized = normalizeLatexDelimiters(md);
  assert.equal(normalized, md);

  const html = renderMd(md);
  assert.equal(html.includes('class="katex"'), false);
  assert.equal(html.includes('class="katex-display"'), false);
  assert.ok(html.includes("\\(x\\)"));
  assert.ok(html.includes("\\[y\\]"));
  assert.ok(html.includes("https://example.com/$1/$2"));
});

test("Currency prose is not mangled as math while legitimate numeric math renders via KaTeX", () => {
  // Single currency
  const singleCurrency = renderMd("It costs $5 today.");
  assert.equal(singleCurrency.includes("katex"), false);
  assert.ok(singleCurrency.includes("It costs $5 today."));

  // Paired currency on same line
  const pairedCurrency = renderMd(
    "Prices are $5 and $10, range $100-$200, or $1,000 to $2,000 ($5.00/$10.00).",
  );
  assert.equal(pairedCurrency.includes("katex"), false);
  assert.ok(pairedCurrency.includes("$5 and $10"));
  assert.ok(pairedCurrency.includes("$100-$200"));
  assert.ok(pairedCurrency.includes("$1,000 to $2,000"));
  assert.ok(pairedCurrency.includes("($5.00/$10.00)"));

  // Shell env vars on same line
  const shellVars = renderMd("Check $HOME and $PATH first.");
  assert.equal(shellVars.includes("katex"), false);
  assert.ok(shellVars.includes("$HOME and $PATH"));

  // Mixed currency + real math on same line (both $...$ and \(...\))
  const mixedDollar = renderMd("Between $5 and $10, we have $x + y$!");
  assert.ok(mixedDollar.includes("Between $5 and $10, we have "));
  assert.ok(mixedDollar.includes('class="katex"'));
  assert.ok(mixedDollar.includes("x + y"));

  const mixedParen = renderMd("Costs $5 and \\(a + b\\) total.");
  assert.ok(mixedParen.includes("Costs $5 and "));
  assert.ok(mixedParen.includes('class="katex"'));
  assert.ok(mixedParen.includes("a + b"));

  const cjkMixed = renderMd("约$50和$x+y$公式，价格$100，$z=1$。");
  assert.ok(cjkMixed.includes("约$50和"));
  assert.ok(cjkMixed.includes("价格$100，"));
  assert.equal(cjkMixed.match(/class="katex"/g)?.length, 2);

  // Legitimate numeric math MUST still render as KaTeX
  for (const expr of ["$2x + 1$", "$1 + 1 = 2$", "$0.5$", "$100\\text{元}$"]) {
    const html = renderMd(`结果是 ${expr}。`);
    assert.ok(
      html.includes('class="katex"'),
      `Expected KaTeX rendering for numeric math ${expr}, got: ${html}`,
    );
  }
});

test("Malformed LaTeX falls back gracefully without throwing and trust:false blocks javascript: hrefs", () => {
  // Malformed syntax should not throw and should use theme danger color token
  const malformedHtml = renderMd("Broken: $\\frac{1}{$ and $\\unknowncmd{x}$");
  assert.ok(malformedHtml.includes("katex-error"));
  assert.ok(malformedHtml.includes("var(--metis-status-danger)"));
  assert.equal(malformedHtml.includes("#cc0000"), false);

  // Security: trust: false MUST block \href{javascript:...} and \htmlClass / \url XSS
  const xssHtml = renderMd(
    "XSS: $\\href{javascript:alert(1)}{click}$ and $\\url{javascript:alert(2)}$",
  );
  assert.equal(/<a\b/i.test(xssHtml), false);
  assert.equal(/href=/i.test(xssHtml), false);
});

test("CJK bold edge cases render <strong> cleanly and preserve non-regression invariants", () => {
  const cases: readonly [string, string][] = [
    ["**注意：**请检查", "<strong>注意：</strong>请检查"],
    ["这是**“重要”**概念", "这是<strong>“重要”</strong>概念"],
    ["**方案 A（推荐）**直接采用", "<strong>方案 A（推荐）</strong>直接采用"],
    ["**30%**的提升", "<strong>30%</strong>的提升"],
    [
      "**`MarkdownBody.tsx`**组件",
      "<strong><code class=\"md-inline-code mono\">MarkdownBody.tsx</code></strong>组件",
    ],
    ["**C++**语言", "<strong>C++</strong>语言"],
  ];

  for (const [input, expected] of cases) {
    const defaultHtml = renderMd(input);
    assert.ok(
      defaultHtml.includes(expected),
      `Default mode failed for ${input}\nExpected substring: ${expected}\nActual: ${defaultHtml}`,
    );
    const compactHtml = renderMd(input, { compact: true });
    assert.ok(
      compactHtml.includes(expected),
      `Compact mode failed for ${input}\nExpected substring: ${expected}\nActual: ${compactHtml}`,
    );
  }

  // Composes with GFM tables, strikethrough, and KaTeX math
  const combined = renderMd(
    [
      "| **列（A）** | 公式 | 状态 |",
      "| --- | --- | --- |",
      "| **值：**1 | $x^2 + 1$ | ~~旧版~~ |",
    ].join("\n"),
  );
  assert.ok(combined.includes("<th><strong>列（A）</strong></th>"));
  assert.ok(combined.includes("<td><strong>值：</strong>1</td>"));
  assert.ok(combined.includes('class="katex"'));
  assert.ok(combined.includes("<del>旧版</del>"));

  // Non-regression: code spans, fenced blocks, escaped stars, snake_case
  const nonReg = renderMd(
    [
      "Code span `**not bold**` and escaped \\*\\*not bold\\*\\* and foo_bar_baz.",
      "",
      "```ts",
      "const s = '**not bold**';",
      "```",
    ].join("\n"),
  );
  assert.equal(nonReg.includes("<strong>"), false);
  assert.equal(nonReg.includes("<em>"), false);
  assert.ok(nonReg.includes("**not bold**"));
  assert.ok(nonReg.includes("foo_bar_baz"));
});

test("completeStreamingMarkdown conservatively closes unclosed trailing bold without touching code, math, or lists", () => {
  // Closes unclosed trailing bold in active paragraph
  assert.equal(
    completeStreamingMarkdown("这是 **正在流式输出"),
    "这是 **正在流式输出**",
  );
  assert.equal(completeStreamingMarkdown("**注意："), "**注意：**");
  assert.equal(
    completeStreamingMarkdown("先看 **已完成** 再看 **进行中"),
    "先看 **已完成** 再看 **进行中**",
  );
  // Handles word-boundary trailing space without producing invalid `**text **`
  assert.equal(
    completeStreamingMarkdown("这是 **重点 "),
    "这是 **重点** ",
  );
  // Handles half-streamed closing delimiter (`*` already emitted)
  assert.equal(
    completeStreamingMarkdown("这是 **重点*"),
    "这是 **重点**",
  );
  // Handles list item streaming bold
  assert.equal(
    completeStreamingMarkdown("- 第一条\n- **第二条正在输出"),
    "- 第一条\n- **第二条正在输出**",
  );

  // Conservative non-interference cases
  const unchangedCases = [
    "这是 **已闭合** 文本",
    "这是 **",
    "这是 **   ",
    "\\*\\*不是加粗",
    "2 ** 8 = 256",
    "* bullet item",
    "- item\n* second item",
    "Use `a ** b` inline",
    "Streaming unclosed code `a ** b",
    "```python\nx = 2 ** 8",
    "```python\nx = 2 ** 8\n```\n普通结尾",
    "$$\nf^{**}(x) = y",
    "Convex conjugate $f^{**}(x)$ is defined.",
    "前一段 **未闭合\n\n新段落没有加粗",
  ];
  for (const sample of unchangedCases) {
    assert.equal(
      completeStreamingMarkdown(sample),
      sample,
      `Expected unchanged for: ${JSON.stringify(sample)}`,
    );
  }

  // MarkdownBody applies streaming bold completion ONLY when streaming=true
  const streamingHtml = renderMd("核心结论：**正在生成", { streaming: true });
  assert.ok(streamingHtml.includes("<strong>正在生成</strong>"));

  const settledHtml = renderMd("核心结论：**正在生成", { streaming: false });
  assert.equal(settledHtml.includes("<strong>"), false);
  assert.ok(settledHtml.includes("**正在生成"));
});

test("stripInlineMarkdown cleans reasoning previews and CompactionDivider renders summary as compact Markdown", () => {
  assert.equal(
    stripInlineMarkdown(
      "### 步骤 1\n检查 **关键路径**：\n- `apps/desktop/renderer/App.tsx`\n- 查看 [设计文档](https://example.com) 与 ~~旧方案~~",
    ),
    "步骤 1 检查 关键路径： apps/desktop/renderer/App.tsx 查看 设计文档 与 旧方案",
  );
  assert.equal(
    stripInlineMarkdown("保留 foo_bar_baz 和 $5 与 **正在思考"),
    "保留 foo_bar_baz 和 $5 与 正在思考",
  );

  // ReasoningBlockView collapsed preview shows stripped plain text without raw ** or backticks
  const reasoningHtml = renderToStaticMarkup(
    React.createElement(ReasoningBlockView, {
      text: "**分析：**先检查 `MarkdownBody.tsx` 的渲染管线",
      density: "normal",
      defaultOpen: false,
    }),
  );
  assert.ok(reasoningHtml.includes('class="reasoning-preview"'));
  assert.ok(reasoningHtml.includes("分析：先检查 MarkdownBody.tsx 的渲染管线"));
  assert.equal(
    reasoningHtml.match(/class="reasoning-preview"[^>]*>([^<]*)</)?.[1]?.includes("**"),
    false,
  );
  assert.equal(
    reasoningHtml.match(/class="reasoning-preview"[^>]*>([^<]*)</)?.[1]?.includes("`"),
    false,
  );

  // CompactionDivider renders summary via MarkdownBody compact
  const compactionHtml = renderToStaticMarkup(
    React.createElement(CompactionDivider, {
      record: {
        compactionId: "c-md",
        beforeTokens: 120_000,
        afterTokens: 32_000,
        summary: "**已归档：**保留 `MarkdownBody.tsx` 改动与公式 $E=mc^2$。",
      },
      defaultSummaryOpen: true,
    }),
  );
  assert.ok(compactionHtml.includes('data-testid="compaction-summary-body"'));
  assert.ok(compactionHtml.includes('class="md-body md-body-compact"'));
  assert.ok(compactionHtml.includes("<strong>已归档：</strong>"));
  assert.ok(compactionHtml.includes("MarkdownBody.tsx"));
  assert.ok(compactionHtml.includes('class="katex"'));
});

test("MarkdownBody image URL transform blocks unsafe schemes and supports resolveImageSrc hook", () => {
  const fakeNode = {
    type: "element",
    tagName: "img",
    properties: {},
    children: [],
  } as never;

  // Dangerous schemes ALWAYS blocked
  assert.equal(markdownUrlTransform("javascript:alert(1)", "src", fakeNode), "");
  assert.equal(markdownUrlTransform("vbscript:msgbox(1)", "src", fakeNode), "");
  assert.equal(
    markdownUrlTransform("java\tscript:alert(1)", "src", fakeNode),
    "",
  );
  assert.equal(
    markdownUrlTransform("data:text/html,<script>alert(1)</script>", "src", fakeNode),
    "",
  );
  assert.equal(
    markdownUrlTransform("data:image/svg+xml,<svg onload=alert(1)/>", "src", fakeNode),
    "",
  );

  // Direct image URLs allowed for src
  assert.equal(
    markdownUrlTransform("https://example.com/a.png", "src", fakeNode),
    "https://example.com/a.png",
  );
  assert.equal(
    markdownUrlTransform("blob:http://localhost:5173/abc", "src", fakeNode),
    "blob:http://localhost:5173/abc",
  );
  const pngDataUrl = "data:image/png;base64,iVBORw0KGgo=";
  assert.equal(markdownUrlTransform(pngDataUrl, "src", fakeNode), pngDataUrl);
  const svgDataUrl = "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=";
  assert.equal(markdownUrlTransform(svgDataUrl, "src", fakeNode), svgDataUrl);

  // Local / relative / file:// paths preserved when allowLocalImageSrc=true
  for (const localPath of [
    "./img.png",
    "../assets/a.webp",
    "assets/foo.svg",
    "/abs/path.png",
    "file:///home/dev/shot.png",
  ]) {
    assert.equal(
      markdownUrlTransform(localPath, "src", fakeNode),
      localPath,
      `Expected local path preserved: ${localPath}`,
    );
  }

  // Without allowLocalImageSrc, file:// is stripped
  const strictTransform = createMarkdownUrlTransform({
    allowFileHref: false,
    allowLocalImageSrc: false,
  });
  assert.equal(
    strictTransform("file:///etc/passwd", "src", fakeNode),
    "",
  );
  assert.equal(strictTransform(pngDataUrl, "src", fakeNode), pngDataUrl);

  // SSR rendering: direct image renders <img class="md-image" loading="lazy">,
  // blocked image NEVER renders <img>, and local image with resolveImageSrc
  // renders loading placeholder with preserved raw path
  const directHtml = renderMd(
    `![远程图](https://example.com/ok.png)\n\n![内联图](${pngDataUrl})`,
  );
  assert.ok(
    directHtml.includes(
      '<img class="md-image" src="https://example.com/ok.png" alt="远程图" loading="lazy"/>',
    ),
  );
  assert.ok(
    directHtml.includes(
      `<img class="md-image" src="${pngDataUrl}" alt="内联图" loading="lazy"/>`,
    ),
  );

  const blockedHtml = renderMd(
    "![bad](javascript:alert(1))\n\n![html](data:text/html,<script>alert(1)</script>)",
  );
  assert.equal(blockedHtml.includes("<img"), false);
  assert.equal(blockedHtml.includes("javascript:"), false);
  assert.equal(blockedHtml.includes("data:text/html"), false);

  const localWithResolverHtml = renderMd(
    "![架构图](./assets/arch.png)\n\n![本地文件](file:///tmp/demo.webp)",
    { resolveImageSrc: async () => "blob:http://localhost/resolved" },
  );
  assert.equal(localWithResolverHtml.includes("<img"), false);
  assert.ok(localWithResolverHtml.includes('data-testid="md-image-loading"'));
  assert.ok(localWithResolverHtml.includes('data-raw-src="./assets/arch.png"'));
  assert.ok(
    localWithResolverHtml.includes('data-raw-src="file:///tmp/demo.webp"'),
  );

  const localWithoutResolverHtml = renderMd("![架构图](./assets/arch.png)");
  assert.equal(localWithoutResolverHtml.includes("<img"), false);
  assert.ok(localWithoutResolverHtml.includes('data-testid="md-image-fallback"'));
  assert.ok(localWithoutResolverHtml.includes("架构图"));
});

test("Markdown preprocessing stays strictly linear on pathological inputs and CSS/entry invariants hold", () => {
  const manyDollars = "$ ".repeat(20_000);
  const t0 = performance.now();
  normalizeLatexDelimiters(manyDollars);
  assert.ok(performance.now() - t0 < 200, "Dollar guard took too long");

  const manyParens = "\\( ".repeat(10_000);
  const t1 = performance.now();
  normalizeLatexDelimiters(manyParens);
  assert.ok(performance.now() - t1 < 200, "Unclosed \\( scan took too long");

  const manyBackticks = `${"`".repeat(20_000)} **streaming`;
  const t2 = performance.now();
  completeStreamingMarkdown(manyBackticks);
  assert.ok(performance.now() - t2 < 200, "Streaming bold scan took too long");

  const manyOpenBrackets = "[".repeat(50_000);
  const t3 = performance.now();
  stripInlineMarkdown(manyOpenBrackets);
  assert.ok(
    performance.now() - t3 < 200,
    "stripInlineMarkdown open-bracket scan took too long",
  );

  const manyImageOpenBrackets = "![".repeat(25_000);
  const t4 = performance.now();
  stripInlineMarkdown(manyImageOpenBrackets);
  assert.ok(
    performance.now() - t4 < 200,
    "stripInlineMarkdown image open-bracket scan took too long",
  );

  // Entry-point & CSS invariants
  const mainTsx = readFileSync(
    fileURLToPath(new URL("../renderer/main.tsx", import.meta.url)),
    "utf8",
  );
  assert.ok(mainTsx.includes("katex/dist/katex.min.css"));

  const streamCss = readFileSync(
    fileURLToPath(new URL("../renderer/styles/stream.css", import.meta.url)),
    "utf8",
  );
  assert.match(streamCss, /\.md-body \.katex,\s*\.md-body \.katex-display/);
  assert.match(streamCss, /\.md-body \.katex-display\s*\{[^}]*overflow-x:\s*auto/);
  assert.match(
    streamCss,
    /\.md-body \.katex-error\s*\{[^}]*var\(--metis-status-danger\)/,
  );
  assert.match(streamCss, /\.md-body \.md-image\s*\{/);
  assert.match(streamCss, /\.md-body \.md-image-fallback\s*\{/);
  assert.equal(/letter-spacing:\s*-/.test(streamCss), false);
});

test("MarkdownBody inline={true} prevents block elements while preserving inline bold, code, and math", () => {
  const orderedHtml = renderMd("1. **背景**与`目标`", {
    compact: true,
    inline: true,
  });
  assert.equal(/<(?:ol|ul|li|blockquote|hr|h[1-6]|pre)\b/i.test(orderedHtml), false);
  assert.ok(orderedHtml.includes("1."));
  assert.ok(orderedHtml.includes("<strong>背景</strong>"));
  assert.ok(orderedHtml.includes("<code"));
  assert.ok(orderedHtml.includes("目标"));

  const headingWithMath = renderMd("1. **核心** `code` $x^2$", {
    compact: true,
    inline: true,
  });
  assert.equal(/<(?:ol|ul|li|blockquote|hr|h[1-6]|pre)\b/i.test(headingWithMath), false);
  assert.ok(headingWithMath.includes("<strong>核心</strong>"));
  assert.ok(headingWithMath.includes("code"));
  assert.ok(headingWithMath.includes('class="katex"'));

  for (const [sample, expectedText] of [
    ["2) 实施步骤", "2) 实施步骤"],
    ["- 概览", "- 概览"],
    ["> 说明", "&gt; 说明"],
    ["# 嵌套", "# 嵌套"],
    ["---", "---"],
  ] as const) {
    const html = renderMd(sample, { compact: true, inline: true });
    assert.equal(
      /<(?:ol|ul|li|blockquote|hr|h[1-6]|pre)\b/i.test(html),
      false,
      `inline mode must not emit block element for ${JSON.stringify(sample)}: ${html}`,
    );
    assert.ok(
      html.includes(expectedText),
      `expected ${expectedText} in ${html}`,
    );
  }
});

test("convertSlashLatexDelimiters skips inline code spans and respects blank-line paragraph boundaries", () => {
  // Closing `\)` inside inline code span MUST NOT close prose `\(`
  const inlineParenCode = "Use \\( to open and `\\)` to close.";
  assert.equal(normalizeLatexDelimiters(inlineParenCode), inlineParenCode);
  const inlineParenHtml = renderMd(inlineParenCode);
  assert.equal(inlineParenHtml.includes('class="katex"'), false);
  assert.ok(inlineParenHtml.includes("<code"));
  assert.ok(inlineParenHtml.includes("\\)"));

  // Unmatched `\[` across paragraph break AND `\]` inside inline code MUST stay literal
  const crossParaBracketCode = "Regex \\[ matches bracket.\n\nUse `\\]` to close.";
  assert.equal(normalizeLatexDelimiters(crossParaBracketCode), crossParaBracketCode);
  const crossParaHtml = renderMd(crossParaBracketCode);
  assert.equal(crossParaHtml.includes('class="katex"'), false);
  assert.ok(crossParaHtml.includes("<code"));
  assert.ok(crossParaHtml.includes("\\]"));

  // Unmatched `\[` with closing `\]` in inline code in the SAME paragraph stays literal
  const sameParaBracketCode = "Regex \\[ matches bracket. Use `\\]` to close.";
  assert.equal(normalizeLatexDelimiters(sameParaBracketCode), sameParaBracketCode);

  // Unmatched `\[` across a blank-line paragraph break MUST NOT swallow subsequent paragraph
  const crossParaPlain = "Regex \\[ matches bracket.\n\nNext paragraph has \\] literal.";
  assert.equal(normalizeLatexDelimiters(crossParaPlain), crossParaPlain);

  // Legitimate multiline `\[\n  a + b\n\]` (no blank line inside) still renders display math
  const legitimateMultiline = "\\[\n  a + b\n\\]";
  const multilineHtml = renderMd(legitimateMultiline);
  assert.ok(multilineHtml.includes('class="katex-display"'));
  assert.ok(multilineHtml.includes("a + b"));
});
