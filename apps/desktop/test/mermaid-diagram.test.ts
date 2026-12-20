import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { PeleError } from "pele/lazy";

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

const {
  MERMAID_RENDER_OPTIONS,
  MermaidDiagram,
  formatMermaidError,
  renderMermaidSvg,
  sanitizeSvgMarkup,
} = await import("../renderer/components/MermaidDiagram.tsx");
const { MarkdownBody } = await import(
  "../renderer/components/MarkdownBody.tsx"
);

test("renderMermaidSvg renders valid themeable SVG for flowchart, sequence, and pie diagrams", async () => {
  assert.equal(MERMAID_RENDER_OPTIONS.links, false);
  assert.equal(MERMAID_RENDER_OPTIONS.images, false);
  assert.equal(MERMAID_RENDER_OPTIONS.responsive, true);

  const flow = await renderMermaidSvg(
    `flowchart LR
  A[用户请求] --> B[Metis 服务端]
  B --> C{审核通过?}`,
    { idPrefix: "metis-test-flow" },
  );
  assert.equal(flow.type, "flowchart");
  assert.ok(flow.width > 0 && flow.height > 0);
  assert.ok(flow.svg.startsWith("<svg"));
  assert.ok(flow.svg.endsWith("</svg>"));
  assert.match(flow.svg, /--pele-bg/);
  assert.match(flow.svg, /--pele-surface/);
  assert.match(flow.svg, /max-width:100%;height:auto/);
  assert.match(flow.svg, /用户请求/);
  assert.match(flow.svg, /Metis 服务端/);

  const seq = await renderMermaidSvg(
    `sequenceDiagram
  participant U as 用户
  participant M as Metis
  U->>M: 发送任务
  M-->>U: 返回结果`,
    { idPrefix: "metis-test-seq" },
  );
  assert.equal(seq.type, "sequence");
  assert.ok(seq.svg.startsWith("<svg") && seq.svg.endsWith("</svg>"));
  assert.match(seq.svg, /发送任务/);

  const pie = await renderMermaidSvg(
    `pie title 资源分布
  "计算" : 60
  "存储" : 40`,
    { idPrefix: "metis-test-pie" },
  );
  assert.equal(pie.type, "pie");
  assert.match(pie.svg, /--pele-series-1/);
});

test("renderMermaidSvg blocks unsafe links, scripts, and event handlers from LLM diagrams", async () => {
  const maliciousDiagram = `flowchart LR
  A["<script>alert(1)</script><img src=x onerror=alert(1)>Safe"] --> B[Target]
  click A "javascript:alert(1)" "danger"
  click B "https://evil.example/phish" "external"`;

  const rendered = await renderMermaidSvg(maliciousDiagram, {
    idPrefix: "metis-sec",
  });

  assert.ok(rendered.svg.startsWith("<svg"));
  assert.equal(/<script\b/i.test(rendered.svg), false);
  assert.equal(/<img\b/i.test(rendered.svg), false);
  assert.equal(/<a\b/i.test(rendered.svg), false);
  assert.equal(/\bon[a-z]+\s*=/i.test(rendered.svg), false);
  assert.equal(/javascript:/i.test(rendered.svg), false);
  assert.equal(/https:\/\/evil\.example/i.test(rendered.svg), false);
});

test("sanitizeSvgMarkup strips dangerous SVG tags, attributes, and schemes while preserving safe refs", () => {
  const dirty = `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)" style="--_bg:var(--pele-bg);background:url(https://evil.test/x.png);color:var(--_fg)">
    <script>alert(2)</script>
    <foreignObject><div onclick="alert(3)">x</div></foreignObject>
    <a href="javascript:alert(4)"><rect x="0" y="0" width="10" height="10" onclick="boom()" /></a>
    <use href="#safe-marker" />
    <image xlink:href="data:image/svg+xml,<svg/>" />
  </svg>`;

  const clean = sanitizeSvgMarkup(dirty);
  assert.equal(/<script/i.test(clean), false);
  assert.equal(/<foreignObject/i.test(clean), false);
  assert.equal(/<a\b/i.test(clean), false);
  assert.equal(/\bon(?:load|click)\s*=/i.test(clean), false);
  assert.equal(/javascript:/i.test(clean), false);
  assert.equal(/data:image/i.test(clean), false);
  assert.equal(/https:\/\/evil\.test/i.test(clean), false);
  assert.match(clean, /href="#safe-marker"/);
  assert.match(clean, /--_bg:var\(--pele-bg\)/);
  assert.match(clean, /color:var\(--_fg\)/);
});

test("sanitizeSvgMarkup defeats nested tag smuggling, custom namespace hrefs, CSS comment obfuscation, <style> exfiltration, and external presentation url()", () => {
  const adversarial = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink">
    <style>
      @import url("https://evil.test/exfil.css");
      .node { fill: var(--pele-surface); background: u/**/rl(https://evil.test/leak.png); stroke: var(--pele-border); }
    </style>
    <scr<script></script>ipt>alert('nested')</script>
    <use x:href="javascript:alert(1)" />
    <use x:href="https://evil.test/sprite.svg#a" />
    <use href="#safe-id" />
    <path d="M0 0 L10 10" filter="url(https://evil.test/f.svg#x)" marker-end="url(#arrow-1)" style="background: u/**/rl(https://evil.test/bg.png); --_bg:var(--pele-bg); color: \\75rl(https://evil.test/esc)" />
  </svg>`;

  const clean = sanitizeSvgMarkup(adversarial);
  assert.equal(/<script/i.test(clean), false);
  assert.equal(/alert\(/i.test(clean), false);
  assert.equal(/javascript:/i.test(clean), false);
  assert.equal(/https:\/\/evil\.test/i.test(clean), false);
  assert.equal(/@import/i.test(clean), false);
  assert.equal(/x:href/i.test(clean), false);
  assert.equal(/filter=/i.test(clean), false);
  assert.match(clean, /href="#safe-id"/);
  assert.match(clean, /marker-end="url\(#arrow-1\)"/);
  assert.match(clean, /fill:\s*var\(--pele-surface\)/);
  assert.match(clean, /stroke:\s*var\(--pele-border\)/);
  assert.match(clean, /--_bg:var\(--pele-bg\)/);
});

test("renderMermaidSvg rejects invalid syntax cleanly and formatMermaidError produces quiet copy", async () => {
  await assert.rejects(
    async () => {
      await renderMermaidSvg("flowchart LR\n  A --> ");
    },
    (err: unknown) => {
      assert.ok(err instanceof PeleError);
      const formatted = formatMermaidError(err);
      assert.ok(formatted.length > 0 && formatted.length <= 120);
      assert.equal(formatted.includes("\n"), false);
      assert.match(formatted, /第 \d+ 行存在语法问题|语法/);
      return true;
    },
  );

  await assert.rejects(
    async () => {
      await renderMermaidSvg("notADiagramType\n  foo -> bar");
    },
    (err: unknown) => {
      assert.ok(err instanceof PeleError);
      assert.equal(formatMermaidError(err), "未识别的 Mermaid 图表类型");
      return true;
    },
  );

  assert.equal(
    formatMermaidError(new PeleError("too big", "limit")),
    "图表内容超出安全渲染限制",
  );
  assert.equal(formatMermaidError(new Error("boom")), "语法未能解析");
});

test("MarkdownBody routes mermaid fences to MermaidDiagram while preserving CodeBlock for other languages", () => {
  const md = [
    "下面是架构图：",
    "",
    "```mermaid",
    "flowchart LR",
    "  A[客户端] --> B[服务端]",
    "```",
    "",
    "以及示例 TypeScript 代码：",
    "",
    "```typescript",
    "export const answer = 42;",
    "```",
  ].join("\n");

  const html = renderToStaticMarkup(
    React.createElement(MarkdownBody, { content: md, streaming: true }),
  );

  assert.match(html, /data-testid="mermaid-diagram"/);
  assert.match(html, /data-diagram-type="flowchart"/);
  assert.match(html, /data-testid="mermaid-copy-btn"/);
  // While streaming / initial SSR mount, never flash an error banner
  assert.equal(html.includes('data-testid="mermaid-error-notice"'), false);
  // Standard code block remains untouched for non-mermaid languages
  assert.match(html, /class="md-code-block"/);
  assert.match(html, /class="md-code-lang">typescript</);
  assert.match(html, /export/);

  // Standalone MermaidDiagram component handles uppercase fence / empty code safely
  const standaloneHtml = renderToStaticMarkup(
    React.createElement(MermaidDiagram, {
      code: "sequenceDiagram\n  A->>B: Hi",
      streaming: false,
    }),
  );
  assert.match(standaloneHtml, /data-testid="mermaid-diagram"/);
  assert.match(standaloneHtml, /data-diagram-type="sequence"/);
});

test("Desktop typography tokens, pele theme parity, and composer dimming removal are intact", () => {
  const tokensCss = readFileSync(
    fileURLToPath(
      new URL("../renderer/styles/tokens.css", import.meta.url),
    ),
    "utf8",
  );
  const composerCss = readFileSync(
    fileURLToPath(
      new URL("../renderer/styles/composer.css", import.meta.url),
    ),
    "utf8",
  );
  const streamCss = readFileSync(
    fileURLToPath(
      new URL("../renderer/styles/stream.css", import.meta.url),
    ),
    "utf8",
  );

  // CJK + Latin unicode-range optical font pairing & CJK monospace fallback
  assert.match(tokensCss, /@font-face/);
  assert.match(tokensCss, /size-adjust:\s*98%/);
  assert.match(
    tokensCss,
    /unicode-range:\s*U\+4E00-9FFF,\s*U\+3400-4DBF,\s*U\+3000-303F,\s*U\+FF00-FFEF/,
  );
  assert.match(tokensCss, /Sarasa Mono SC/);

  // Required --pele-* mappings in both dark and light theme blocks
  const lightSplit = tokensCss.split('[data-theme="light"]');
  assert.equal(lightSplit.length, 2);
  const darkBlock = lightSplit[0]!;
  const lightBlock = lightSplit[1]!;
  for (const token of [
    "--pele-bg",
    "--pele-fg",
    "--pele-muted",
    "--pele-line",
    "--pele-surface",
    "--pele-surface-alt",
    "--pele-border",
    "--pele-accent",
    "--pele-critical",
    "--pele-error",
    "--pele-fg-on-dark",
    "--pele-fg-on-light",
    "--pele-font",
    "--pele-font-mono",
    "--pele-radius",
    "--pele-series-1",
    "--pele-series-8",
  ]) {
    assert.ok(darkBlock.includes(`${token}:`), `dark theme missing ${token}`);
    assert.ok(lightBlock.includes(`${token}:`), `light theme missing ${token}`);
  }

  // Composer dimming gradient removed & hairline scroll-below rule present
  assert.equal(composerCss.includes(".composer-dock-wrap::before"), false);
  assert.match(composerCss, /\.composer-dock-wrap\.has-scroll-below/);
  assert.match(composerCss, /padding:\s*24px 32px 32px 24px/);

  // Bilingual CSS properties on prose & explicit reset on code, no negative letter-spacing
  assert.match(streamCss, /text-autospace:\s*normal/);
  assert.match(streamCss, /text-spacing-trim:\s*trim-start/);
  assert.match(streamCss, /line-break:\s*strict/);
  assert.match(streamCss, /text-autospace:\s*no-autospace/);
  assert.match(streamCss, /max-width:\s*min\(100%,\s*44ic\)/);
  assert.equal(/letter-spacing:\s*-/.test(streamCss), false);
  assert.equal(/letter-spacing:\s*-/.test(composerCss), false);
});
