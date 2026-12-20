import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type {
  MetisSessionArtifact,
  MetisSessionArtifactContent,
} from "@metis/protocol/runtime";
import {
  collectAllSectionIds,
  findSectionPathIds,
  parseMarkdownOutline,
  slugifyHeading,
  stripInlineMarkdown,
} from "../renderer/components/artifacts-outline.ts";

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

const { ArtifactsPane } = await import(
  "../renderer/components/ArtifactsPane.tsx"
);
const { computeInspectorMaxWidth, InspectorPane } = await import(
  "../renderer/components/InspectorPane.tsx"
);
const { FilesView, isMarkdownFilePath } = await import(
  "../renderer/components/FilesView.tsx"
);
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");

function makeArtifact(
  overrides: Partial<MetisSessionArtifact> = {},
): MetisSessionArtifact {
  return {
    id: "art-1",
    sessionId: "sess-outline",
    name: "design.md",
    relativePath: "docs/design.md",
    kind: "markdown",
    title: "设计文档",
    bytes: 2048,
    updatedAtMs: 1_700_000_010_000,
    revision: "1",
    mimeType: "text/markdown",
    source: "agy-brain",
    ...overrides,
  };
}

function renderWithBridge(node: React.ReactElement): string {
  const stubBridge = {
    mode: "electron",
    getSnapshot: async () => null,
    subscribe: () => () => {},
    getWorkspaceFiles: async () => [],
    getWorkspaceDiff: async () => ({
      scope: "working-tree",
      isGitRepo: true,
      files: [],
    }),
  };
  return renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      { value: { bridge: stubBridge as never, snapshot: null } },
      node,
    ),
  );
}

test("parseMarkdownOutline ignores # headings inside backtick and tilde fenced code blocks", () => {
  const md = [
    "# Overview",
    "",
    "Here is a shell script:",
    "",
    "```bash",
    "# Not a heading",
    "## Also not a heading",
    "echo 'hello'",
    "```",
    "",
    "And a tilde fence:",
    "",
    "~~~markdown",
    "# Fake Heading In Tilde Fence",
    "### Another Fake",
    "~~~",
    "",
    "And a 4-backtick fence containing a 3-backtick inner block:",
    "",
    "````markdown",
    "```",
    "# Still inside 4-backtick fence",
    "```",
    "## Still inside too",
    "````",
    "",
    "## Real Section",
    "",
    "Body after fences.",
  ].join("\n");

  const parsed = parseMarkdownOutline(md);

  assert.equal(parsed.preambleMarkdown, "");
  assert.equal(parsed.sections.length, 1);
  assert.equal(parsed.sections[0]?.title, "Overview");
  assert.equal(parsed.sections[0]?.children.length, 1);
  assert.equal(parsed.sections[0]?.children[0]?.title, "Real Section");
  assert.equal(parsed.sections[0]?.children[0]?.bodyMarkdown, "Body after fences.");

  assert.ok(parsed.sections[0]?.bodyMarkdown.includes("# Not a heading"));
  assert.ok(
    parsed.sections[0]?.bodyMarkdown.includes("# Fake Heading In Tilde Fence"),
  );
  assert.ok(
    parsed.sections[0]?.bodyMarkdown.includes("# Still inside 4-backtick fence"),
  );

  assert.deepEqual(
    parsed.toc.map((t) => ({ id: t.id, level: t.level, title: t.title })),
    [
      { id: "overview", level: 1, title: "Overview" },
      { id: "real-section", level: 2, title: "Real Section" },
    ],
  );
});

test("parseMarkdownOutline handles unclosed fenced code block at EOF safely", () => {
  const md = [
    "# Intro",
    "",
    "```python",
    "# comment in unclosed block",
    "## another comment",
  ].join("\n");

  const parsed = parseMarkdownOutline(md);
  assert.equal(parsed.toc.length, 1);
  assert.equal(parsed.toc[0]?.title, "Intro");
  assert.ok(parsed.sections[0]?.bodyMarkdown.includes("## another comment"));
});

test("parseMarkdownOutline builds nested H1-H4 hierarchy and preserves H5/H6 in body", () => {
  const md = [
    "# Chapter 1",
    "Intro 1",
    "## Section 1.1",
    "Body 1.1",
    "### Sub 1.1.1",
    "Body 1.1.1",
    "#### Detail 1.1.1.a",
    "Body 1.1.1.a",
    "##### Deep note",
    "Deep paragraph",
    "## Section 1.2",
    "Body 1.2",
    "# Chapter 2",
    "### Skipped Level Child",
    "Body 2.x",
  ].join("\n");

  const parsed = parseMarkdownOutline(md);

  assert.equal(parsed.sections.length, 2);
  const ch1 = parsed.sections[0]!;
  assert.equal(ch1.level, 1);
  assert.equal(ch1.title, "Chapter 1");
  assert.equal(ch1.bodyMarkdown, "Intro 1");
  assert.equal(ch1.children.length, 2);

  const s11 = ch1.children[0]!;
  assert.equal(s11.level, 2);
  assert.equal(s11.title, "Section 1.1");
  assert.equal(s11.children.length, 1);

  const s111 = s11.children[0]!;
  assert.equal(s111.level, 3);
  assert.equal(s111.children.length, 1);

  const d111a = s111.children[0]!;
  assert.equal(d111a.level, 4);
  assert.equal(d111a.title, "Detail 1.1.1.a");
  assert.equal(
    d111a.bodyMarkdown,
    "Body 1.1.1.a\n##### Deep note\nDeep paragraph",
  );

  const s12 = ch1.children[1]!;
  assert.equal(s12.level, 2);
  assert.equal(s12.title, "Section 1.2");
  assert.equal(s12.bodyMarkdown, "Body 1.2");

  const ch2 = parsed.sections[1]!;
  assert.equal(ch2.level, 1);
  assert.equal(ch2.children.length, 1);
  assert.equal(ch2.children[0]?.level, 3);
  assert.equal(ch2.children[0]?.title, "Skipped Level Child");

  assert.deepEqual(
    parsed.toc.map((entry) => entry.title),
    [
      "Chapter 1",
      "Section 1.1",
      "Sub 1.1.1",
      "Detail 1.1.1.a",
      "Section 1.2",
      "Chapter 2",
      "Skipped Level Child",
    ],
  );

  assert.deepEqual(findSectionPathIds(parsed.sections, d111a.id), [
    ch1.id,
    s11.id,
    s111.id,
    d111a.id,
  ]);
  assert.deepEqual(
    collectAllSectionIds(parsed.sections),
    parsed.toc.map((t) => t.id),
  );
});

test("parseMarkdownOutline captures preamble before first heading and headingless documents", () => {
  const withPreamble = [
    "Lead summary line.",
    "",
    "> Callout quote",
    "",
    "## First Heading",
    "Section content.",
  ].join("\n");

  const parsed = parseMarkdownOutline(withPreamble);
  assert.equal(parsed.preambleMarkdown, "Lead summary line.\n\n> Callout quote");
  assert.equal(parsed.sections.length, 1);
  assert.equal(parsed.sections[0]?.title, "First Heading");
  assert.equal(parsed.sections[0]?.bodyMarkdown, "Section content.");

  const noHeadings = parseMarkdownOutline(
    "Just plain markdown **text**.\n\n- item 1",
  );
  assert.equal(
    noHeadings.preambleMarkdown,
    "Just plain markdown **text**.\n\n- item 1",
  );
  assert.deepEqual(noHeadings.sections, []);
  assert.deepEqual(noHeadings.toc, []);

  const empty = parseMarkdownOutline("   \n\t\n");
  assert.equal(empty.preambleMarkdown, "");
  assert.deepEqual(empty.sections, []);
  assert.deepEqual(empty.toc, []);
});

test("parseMarkdownOutline deduplicates identical heading slugs and supports Chinese headings", () => {
  const md = [
    "# 架构设计",
    "总体方案",
    "## 实现细节",
    "第一部分",
    "## 实现细节",
    "第二部分",
    "### 实现细节-2",
    "显式碰撞测试",
    "## 实现细节",
    "第三部分",
    "## `InspectorPane` 与 **渲染器** [文档](https://example.com) ##",
    "行内格式剥离测试",
  ].join("\n");

  const parsed = parseMarkdownOutline(md);

  assert.deepEqual(
    parsed.toc.map((entry) => ({ id: entry.id, title: entry.title })),
    [
      { id: "架构设计", title: "架构设计" },
      { id: "实现细节", title: "实现细节" },
      { id: "实现细节-2", title: "实现细节" },
      { id: "实现细节-2-2", title: "实现细节-2" },
      { id: "实现细节-3", title: "实现细节" },
      {
        id: "inspectorpane-与-渲染器-文档",
        title: "InspectorPane 与 渲染器 文档",
      },
    ],
  );

  const lastSection = parsed.sections[0]?.children.at(-1);
  assert.equal(
    lastSection?.rawTitle,
    "`InspectorPane` 与 **渲染器** [文档](https://example.com)",
  );

  assert.equal(slugifyHeading("!!!"), "section");
  assert.equal(
    slugifyHeading("Phase 1D — 右侧审阅面板"),
    "phase-1d-右侧审阅面板",
  );
  assert.equal(
    stripInlineMarkdown("Use `corepack pnpm` for **CI**"),
    "Use corepack pnpm for CI",
  );
});

test("parseMarkdownOutline handles CRLF line endings and ignores hashtags without trailing space", () => {
  const md = "# Title\r\n\r\n#not-a-heading\r\n\r\n## Next\r\nBody\r\n";
  const parsed = parseMarkdownOutline(md);

  assert.equal(parsed.toc.length, 2);
  assert.equal(parsed.sections[0]?.bodyMarkdown, "#not-a-heading");
  assert.equal(parsed.sections[0]?.children[0]?.title, "Next");
  assert.equal(parsed.sections[0]?.children[0]?.line, 5);
});

test("InspectorPane responsive max width ceiling & unified Chinese tabs", () => {
  assert.equal(computeInspectorMaxWidth(960), 680);
  assert.equal(computeInspectorMaxWidth(1280), 880);
  assert.equal(computeInspectorMaxWidth(1440), 1040);
  assert.equal(computeInspectorMaxWidth(2560), 1120);

  const html = renderWithBridge(
    React.createElement(InspectorPane, {
      visible: true,
      nodeId: "local",
      workspaceId: "metis",
      sessionId: "sess-outline",
      cwd: "/work/metis",
      hostName: "本机",
      activeTab: "diff",
      onChangeTab: () => {},
      artifacts: [makeArtifact()],
      inlineComments: [],
      onAddComment: () => {},
      onRemoveComment: () => {},
      onSendComments: () => {},
      fullWidth: false,
      onToggleFullWidth: () => {},
      onClose: () => {},
    }),
  );

  assert.ok(html.includes('data-testid="inspector-tab-diff"'));
  assert.ok(html.includes('data-testid="inspector-tab-files"'));
  assert.ok(html.includes('data-testid="inspector-tab-artifacts"'));
  assert.ok(html.includes(">变更<"));
  assert.ok(html.includes(">文件<"));
  assert.ok(html.includes(">文档<"));
});

test("ArtifactsPane drawer defaults closed even at wide paneWidth, docks when >=640, overlays when <640, and wires selection/folding", () => {
  const doc1 = makeArtifact({ id: "art-1", title: "架构文档" });
  const doc2 = makeArtifact({
    id: "art-2",
    name: "notes.md",
    relativePath: "docs/notes.md",
    title: "补充记录",
  });
  const mdContent: MetisSessionArtifactContent = {
    artifact: doc1,
    encoding: "utf8",
    content: "# 总览\n\n第一段正文\n\n## 子章节\n\n详细说明",
    truncated: false,
  };

  // 1. Default closed even when paneWidth is wide (900px) — never auto-pops!
  const wideClosedHtml = renderWithBridge(
    React.createElement(ArtifactsPane, {
      sessionId: "sess-outline",
      artifacts: [doc1, doc2],
      paneWidth: 900,
      fullWidth: false,
      active: true,
      initialContent: mdContent,
    }),
  );
  assert.ok(!wideClosedHtml.includes('data-testid="artifacts-list"'));
  assert.ok(wideClosedHtml.includes('data-testid="artifacts-drawer-toggle"'));
  assert.ok(wideClosedHtml.includes('data-testid="artifact-action-fold-all"'));
  assert.ok(wideClosedHtml.includes('data-testid="artifact-section-toggle-总览"'));
  assert.ok(wideClosedHtml.includes('data-selectable="true"'));
  assert.ok(wideClosedHtml.includes('data-select-all-root="true"'));

  // 2. When user opens drawer at wide width (>= 640), renders docked + resizer + docs list (multi doc)
  const dockedHtml = renderWithBridge(
    React.createElement(ArtifactsPane, {
      sessionId: "sess-outline",
      artifacts: [doc1, doc2],
      paneWidth: 720,
      fullWidth: false,
      active: true,
      initialDrawerOpen: true,
      initialContent: mdContent,
    }),
  );
  assert.ok(dockedHtml.includes("artifacts-drawer docked"));
  assert.ok(dockedHtml.includes('data-testid="artifacts-resizer"'));
  assert.ok(dockedHtml.includes('data-testid="artifacts-docs-nav"'));
  assert.ok(!dockedHtml.includes('data-testid="artifacts-drawer-backdrop"'));

  // 3. Single Markdown doc auto-defaults drawer tab to 大纲 (TOC)
  const singleDocTocHtml = renderWithBridge(
    React.createElement(ArtifactsPane, {
      sessionId: "sess-outline",
      artifacts: [doc1],
      paneWidth: 720,
      fullWidth: false,
      active: true,
      initialDrawerOpen: true,
      initialContent: mdContent,
    }),
  );
  assert.ok(singleDocTocHtml.includes('data-testid="artifacts-toc"'));
  assert.ok(singleDocTocHtml.includes('data-testid="artifact-toc-item-总览"'));
  assert.ok(singleDocTocHtml.includes('data-testid="artifact-toc-item-子章节"'));

  // 4. Narrow pane (< 640) with drawer open renders dismissible overlay + backdrop (no resizer)
  const overlayHtml = renderWithBridge(
    React.createElement(ArtifactsPane, {
      sessionId: "sess-outline",
      artifacts: [doc1, doc2],
      paneWidth: 500,
      fullWidth: false,
      active: true,
      initialDrawerOpen: true,
      initialContent: mdContent,
    }),
  );
  assert.ok(overlayHtml.includes("artifacts-drawer overlay"));
  assert.ok(overlayHtml.includes('data-testid="artifacts-drawer-backdrop"'));
  assert.ok(!overlayHtml.includes('data-testid="artifacts-resizer"'));

  // 5. Plain text artifact sets data-selectable="true" on <pre> and data-select-all-root="true"
  const txtDoc = makeArtifact({
    id: "art-txt",
    name: "output.log",
    relativePath: "output.log",
    kind: "text",
    title: "Log",
    mimeType: "text/plain",
  });
  const txtHtml = renderWithBridge(
    React.createElement(ArtifactsPane, {
      sessionId: "sess-outline",
      artifacts: [txtDoc],
      paneWidth: 500,
      fullWidth: false,
      active: true,
      initialContent: {
        artifact: txtDoc,
        encoding: "utf8",
        content: "hello log",
        truncated: false,
      },
    }),
  );
  assert.ok(txtHtml.includes('data-testid="artifacts-text-view"'));
  assert.ok(txtHtml.includes('data-selectable="true"'));
  assert.ok(txtHtml.includes('data-select-all-root="true"'));
});

test("FilesView identifies Markdown file paths and renders collapse-all directories action", () => {
  assert.equal(isMarkdownFilePath("README.md"), true);
  assert.equal(isMarkdownFilePath("docs/guide.MARKDOWN"), true);
  assert.equal(isMarkdownFilePath("src/index.ts"), false);
  assert.equal(isMarkdownFilePath(null), false);

  const html = renderWithBridge(
    React.createElement(FilesView, {
      nodeId: "local",
      workspaceId: "metis",
      cwd: "/work/metis",
      active: true,
    }),
  );
  assert.ok(html.includes('data-testid="files-collapse-all-dirs"'));
});
