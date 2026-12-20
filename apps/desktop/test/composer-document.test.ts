import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { EditorState } from "@codemirror/state";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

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
  COMPOSER_SENTINEL_END,
  COMPOSER_SENTINEL_START,
  collapseRangeToPastedNode,
  createEmptyComposerDocument,
  createPastedTextNode,
  createSentinelToken,
  detectEditorTrigger,
  expandPastedNodeInDocument,
  findSentinelTokens,
  insertInlineNodeInDocument,
  pruneOrphanInlineNodes,
  removeInlineNodeFromDocument,
  serializeComposerDocument,
  shouldAutoCollapsePaste,
} = await import("../renderer/components/composer-document.ts");

const {
  InlineNodeWidget,
  MarkdownComposerEditor,
  buildInlineNodeDecorations,
  buildMarkdownLivePreviewDecorations,
  createInlineNodeExtension,
  inlineNodesField,
  setInlineNodesEffect,
} = await import("../renderer/components/MarkdownComposerEditor.tsx");

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO7Z0s8AAAAASUVORK5CYII=";

test("serializeComposerDocument preserves exact left-to-right interleaved ordering across all node kinds", () => {
  const tImg = createSentinelToken("img_1");
  const tPaste = createSentinelToken("paste-1");
  const tFile = createSentinelToken("file-1");
  const tDiff = createSentinelToken("diff-1");
  const tDir = createSentinelToken("dir-1");
  const tQuote = createSentinelToken("quote-1");

  const doc = {
    rawBuffer: `请对比 ${tImg} 中的异常日志，并检查 ${tPaste} ${tFile} ${tDiff} ${tDir} ${tQuote} 后给出修复方案。`,
    inlineNodes: {
      img_1: {
        id: "img_1",
        kind: "image" as const,
        name: "error-screen.png",
        mimeType: "image/png",
        dataBase64: TINY_PNG_BASE64,
        previewUrl: `data:image/png;base64,${TINY_PNG_BASE64}`,
        sizeBytes: 1280,
        width: 1440,
        height: 900,
      },
      "paste-1": {
        id: "paste-1",
        kind: "pasted_text" as const,
        label: "粘贴片段 (7 行)",
        text: "line1\nline2\nline3\nline4\nline5\nline6\nline7",
        lineCount: 7,
      },
      "file-1": {
        id: "file-1",
        kind: "file_ref" as const,
        path: "src/app.ts",
        label: "app.ts:10-25",
        startLine: 10,
        endLine: 25,
        snippet: "export function boot() {}",
      },
      "diff-1": {
        id: "diff-1",
        kind: "diff_snippet" as const,
        path: "src/router.ts",
        label: "router.ts:42-48",
        text: "- oldRoute()\n+ newRoute()",
        startLine: 42,
        endLine: 48,
      },
      "dir-1": {
        id: "dir-1",
        kind: "directory" as const,
        path: "/workspace/shared-specs",
        label: "shared-specs",
      },
      "quote-1": {
        id: "quote-1",
        kind: "quote" as const,
        label: "引用助手 #2",
        text: "建议优先保证 IME 组合态零中断。",
        source: "assistant#2",
      },
    },
  };

  const serialized = serializeComposerDocument(doc);
  assert.equal(serialized.isEmpty, false);
  assert.equal(serialized.hasStructuredContent, true);
  assert.deepEqual(serialized.referencedNodeIds, [
    "img_1",
    "paste-1",
    "file-1",
    "diff-1",
    "dir-1",
    "quote-1",
  ]);

  // Whitespace-only separators between adjacent chips do NOT emit spurious text parts.
  assert.deepEqual(
    serialized.contentParts.map((p) => p.type),
    [
      "text",
      "image",
      "text",
      "pasted_text",
      "file_ref",
      "file_ref",
      "file_ref",
      "quote",
      "text",
    ],
  );

  assert.deepEqual(serialized.contentParts[0], {
    type: "text",
    text: "请对比 ",
  });
  assert.deepEqual(serialized.contentParts[1], {
    type: "image",
    name: "error-screen.png",
    mimeType: "image/png",
    dataBase64: TINY_PNG_BASE64,
    sizeBytes: 1280,
    width: 1440,
    height: 900,
    previewUrl: `data:image/png;base64,${TINY_PNG_BASE64}`,
  });
  assert.deepEqual(serialized.contentParts[2], {
    type: "text",
    text: " 中的异常日志，并检查 ",
  });
  assert.deepEqual(serialized.contentParts[3], {
    type: "pasted_text",
    label: "粘贴片段 (7 行)",
    text: "line1\nline2\nline3\nline4\nline5\nline6\nline7",
    lineCount: 7,
  });
  assert.deepEqual(serialized.contentParts[4], {
    type: "file_ref",
    path: "src/app.ts",
    label: "app.ts:10-25",
    startLine: 10,
    endLine: 25,
    snippet: "export function boot() {}",
  });
  // diff_snippet maps cleanly to file_ref with snippet
  assert.deepEqual(serialized.contentParts[5], {
    type: "file_ref",
    path: "src/router.ts",
    label: "router.ts:42-48",
    startLine: 42,
    endLine: 48,
    snippet: "- oldRoute()\n+ newRoute()",
  });
  // directory maps cleanly to file_ref with path
  assert.deepEqual(serialized.contentParts[6], {
    type: "file_ref",
    path: "/workspace/shared-specs",
    label: "shared-specs",
  });
  assert.deepEqual(serialized.contentParts[7], {
    type: "quote",
    text: "建议优先保证 IME 组合态零中断。",
    label: "引用助手 #2",
    source: "assistant#2",
  });
  assert.deepEqual(serialized.contentParts[8], {
    type: "text",
    text: " 后给出修复方案。",
  });

  // plainDisplayText must never leak PUA sentinels
  assert.equal(serialized.plainDisplayText.includes(COMPOSER_SENTINEL_START), false);
  assert.equal(serialized.plainDisplayText.includes(COMPOSER_SENTINEL_END), false);
  assert.match(serialized.plainDisplayText, /\[图片: error-screen\.png\]/);
  assert.match(serialized.plainDisplayText, /@src\/app\.ts:10-25/);

  // previewBlocks preserve exact order and 0-based index
  assert.equal(serialized.previewBlocks.length, serialized.contentParts.length);
  serialized.previewBlocks.forEach((block, i) => {
    assert.equal(block.index, i);
    assert.ok(block.kindLabel.length > 0);
    assert.ok(block.title.length > 0);
  });
  assert.equal(serialized.previewBlocks[1]?.kindLabel, "图片");
  assert.match(serialized.previewBlocks[1]?.preview ?? "", /PNG · 1440×900/);
  assert.equal(serialized.previewBlocks[3]?.lineCount, 7);
});

test("serializeComposerDocument drops dangling sentinels and handles empty/whitespace docs", () => {
  const empty = serializeComposerDocument(createEmptyComposerDocument());
  assert.equal(empty.isEmpty, true);
  assert.equal(empty.hasStructuredContent, false);
  assert.equal(empty.plainDisplayText, "");
  assert.deepEqual(empty.contentParts, []);

  const whitespace = serializeComposerDocument({
    rawBuffer: "   \n\t  ",
    inlineNodes: {},
  });
  assert.equal(whitespace.isEmpty, true);
  assert.deepEqual(whitespace.contentParts, []);

  const ghost = createSentinelToken("deleted-node");
  const withGhost = serializeComposerDocument({
    rawBuffer: `Hello ${ghost}World`,
    inlineNodes: {},
  });
  assert.equal(withGhost.hasStructuredContent, false);
  assert.deepEqual(withGhost.contentParts, [
    { type: "text", text: "Hello World" },
  ]);
  assert.equal(withGhost.plainDisplayText, "Hello World");
});

test("expandPastedNodeInDocument restores bytes verbatim including backslashes, $&/$$ patterns, code fences, and CJK", () => {
  const trickyText = [
    "路径：C:\\Users\\dev\\metis\\notes.md",
    "正则替换符号：$& / $$ / $1 / $` / $'",
    "```ts",
    "const re = /foo\\d+/g;",
    "console.log(`模板 ${value}`);",
    "```",
    "",
    "中文段落与 English 混排结尾。",
  ].join("\n");

  const node = createPastedTextNode(trickyText, "paste_tricky");
  const token = createSentinelToken("paste_tricky");
  const doc = {
    rawBuffer: `前文\n${token}\n后文`,
    inlineNodes: {
      paste_tricky: node,
      other: {
        id: "other",
        kind: "directory" as const,
        path: "/tmp/ref",
        label: "ref",
      },
    },
  };

  const expanded = expandPastedNodeInDocument(doc, "paste_tricky");
  assert.ok(expanded);
  assert.equal(expanded.insertedFrom, 3);
  assert.equal(expanded.insertedTo, 3 + trickyText.length);
  assert.equal(expanded.doc.rawBuffer, `前文\n${trickyText}\n后文`);
  assert.equal(
    expanded.doc.rawBuffer.slice(expanded.insertedFrom, expanded.insertedTo),
    trickyText,
  );
  assert.equal(expanded.doc.inlineNodes.paste_tricky, undefined);
  assert.ok(expanded.doc.inlineNodes.other);

  // Non-existent or non-paste node returns null cleanly.
  assert.equal(expandPastedNodeInDocument(doc, "missing"), null);
  assert.equal(expandPastedNodeInDocument(doc, "other"), null);
});

test("collapseRangeToPastedNode and expandPastedNodeInDocument round-trip byte-for-byte", () => {
  const original =
    "Header:\nconst a = '\\\\path\\\\$1';\nconst b = '你好世界';\nconst c = `code`;\nFooter.";
  const initialDoc = { rawBuffer: original, inlineNodes: {} };
  const from = original.indexOf("const a");
  const to = original.indexOf("\nFooter.");

  const collapsed = collapseRangeToPastedNode(initialDoc, from, to, "paste_rt");
  assert.ok(collapsed);
  assert.equal(collapsed.node.kind, "pasted_text");
  assert.equal(collapsed.node.lineCount, 3);
  assert.equal(collapsed.node.label, "粘贴片段 (3 行)");
  assert.equal(collapsed.tokenStart, from);
  assert.equal(
    collapsed.tokenEnd,
    from + createSentinelToken("paste_rt").length,
  );
  assert.equal(
    collapsed.doc.rawBuffer.includes(createSentinelToken("paste_rt")),
    true,
  );

  const expanded = expandPastedNodeInDocument(collapsed.doc, "paste_rt");
  assert.ok(expanded);
  assert.equal(expanded.doc.rawBuffer, original);
  assert.equal(expanded.insertedFrom, from);
  assert.equal(expanded.insertedTo, to);
  assert.deepEqual(expanded.doc.inlineNodes, {});

  // Empty range returns null.
  assert.equal(collapseRangeToPastedNode(initialDoc, 5, 5, "empty"), null);
});

test("shouldAutoCollapsePaste enforces >= 6 lines or >= 260 chars with CRLF normalization", () => {
  assert.equal(shouldAutoCollapsePaste(""), false);
  assert.equal(shouldAutoCollapsePaste("short text"), false);
  assert.equal(shouldAutoCollapsePaste("1\n2\n3\n4\n5"), false);
  assert.equal(shouldAutoCollapsePaste("1\n2\n3\n4\n5\n6"), true);

  // CRLF normalization for both line count and character count
  assert.equal(shouldAutoCollapsePaste("1\r\n2\r\n3\r\n4\r\n5"), false);
  assert.equal(shouldAutoCollapsePaste("1\r\n2\r\n3\r\n4\r\n5\r\n6"), true);

  assert.equal(shouldAutoCollapsePaste("a".repeat(259)), false);
  assert.equal(shouldAutoCollapsePaste("a".repeat(260)), true);
  // 257 chars + 2 CRLF = 261 raw chars, but only 259 normalized chars & 3 lines -> false
  assert.equal(
    shouldAutoCollapsePaste(`${"a".repeat(100)}\r\n${"b".repeat(100)}\r\n${"c".repeat(57)}`),
    false,
  );
  assert.equal(
    shouldAutoCollapsePaste(`${"a".repeat(100)}\r\n${"b".repeat(100)}\r\n${"c".repeat(58)}`),
    true,
  );
});

test("detectEditorTrigger handles / and @ cleanly alongside sentinel tokens and never fires inside sentinels", () => {
  assert.deepEqual(detectEditorTrigger("/", 1), {
    kind: "slash",
    token: "/",
    query: "",
    from: 0,
    to: 1,
  });
  assert.deepEqual(detectEditorTrigger("  /plan", 7), {
    kind: "slash",
    token: "/plan",
    query: "plan",
    from: 2,
    to: 7,
  });

  // Leading sentinel tokens ignored for `/` detection
  const chip = createSentinelToken("img1");
  const afterChipSlash = `${chip} /compact`;
  assert.deepEqual(detectEditorTrigger(afterChipSlash, afterChipSlash.length), {
    kind: "slash",
    token: "/compact",
    query: "compact",
    from: chip.length + 1,
    to: afterChipSlash.length,
  });

  // Non-leading `/` or comments/paths do NOT trigger
  assert.equal(detectEditorTrigger("hello /plan", 11), null);
  assert.equal(detectEditorTrigger(`hi ${chip} /plan`, `hi ${chip} /plan`.length), null);
  assert.equal(detectEditorTrigger("//comment", 9), null);
  assert.equal(detectEditorTrigger("/usr/bin", 8), null);

  // `@` mentions at start, after space, after CJK + space, and after sentinel token
  assert.deepEqual(detectEditorTrigger("@App", 4), {
    kind: "file",
    token: "@App",
    query: "App",
    from: 0,
    to: 4,
  });
  assert.deepEqual(detectEditorTrigger("请查看 @src/设计.md", "请查看 @src/设计.md".length), {
    kind: "file",
    token: "@src/设计.md",
    query: "src/设计.md",
    from: 4,
    to: "请查看 @src/设计.md".length,
  });
  const afterChipAt = `${chip}@README.md`;
  assert.deepEqual(detectEditorTrigger(afterChipAt, afterChipAt.length), {
    kind: "file",
    token: "@README.md",
    query: "README.md",
    from: chip.length,
    to: afterChipAt.length,
  });
  // Email must NOT trigger `@`
  assert.equal(detectEditorTrigger("contact user@example.com", 24), null);

  // Cursor strictly inside a sentinel token MUST NEVER trigger
  const slashInsideText = `/plan ${chip}`;
  const sentinelMatch = findSentinelTokens(slashInsideText)[0];
  assert.ok(sentinelMatch);
  for (let offset = sentinelMatch.from + 1; offset < sentinelMatch.to; offset += 1) {
    assert.equal(detectEditorTrigger(slashInsideText, offset), null);
  }
});

test("pruneOrphanInlineNodes removes nodes deleted by Backspace while preserving referential stability when clean", () => {
  const n1 = createPastedTextNode("line1\nline2", "p1");
  const n2 = {
    id: "f1",
    kind: "file_ref" as const,
    path: "src/main.ts",
    label: "main.ts",
  };
  const step1 = insertInlineNodeInDocument(createEmptyComposerDocument(), n1);
  const step2 = insertInlineNodeInDocument(step1.doc, n2);

  // No orphans -> exact same reference returned
  assert.equal(pruneOrphanInlineNodes(step2.doc), step2.doc);

  // Simulate Backspace deleting `p1`'s sentinel token from rawBuffer without touching inlineNodes
  const afterBackspace = {
    rawBuffer: step2.doc.rawBuffer.replace(createSentinelToken("p1"), ""),
    inlineNodes: step2.doc.inlineNodes,
  };
  assert.ok(afterBackspace.inlineNodes.p1);
  const pruned = pruneOrphanInlineNodes(afterBackspace);
  assert.equal(pruned.inlineNodes.p1, undefined);
  assert.deepEqual(pruned.inlineNodes.f1, n2);

  // Explicit removal helper removes both token and metadata
  const removed = removeInlineNodeFromDocument(pruned, "f1");
  assert.equal(removed.rawBuffer, "");
  assert.deepEqual(removed.inlineNodes, {});
});

test("buildMarkdownLivePreviewDecorations hides syntax off-cursor, reveals on-cursor, and preserves fenced code", () => {
  const sample = [
    "# 标题一",
    "正文 **粗体** *斜体* ~~删除~~ `code` ***嵌套***",
    "> 引用行",
    "```ts",
    "const x = 1;",
    "```",
    "尾行",
  ].join("\n");

  const collectDecos = (cursor: number) => {
    const state = EditorState.create({
      doc: sample,
      selection: { anchor: cursor },
      extensions: [markdown({ base: markdownLanguage })],
    });
    const decoSet = buildMarkdownLivePreviewDecorations(state, [
      { from: 0, to: state.doc.length },
    ]);
    const hiddenRanges: Array<{ from: number; to: number; text: string }> = [];
    const classes: string[] = [];
    decoSet.between(0, state.doc.length, (from, to, value) => {
      const spec = value.spec as { class?: string; widget?: unknown };
      if (spec.class) {
        classes.push(spec.class);
      } else if (from < to) {
        hiddenRanges.push({ from, to, text: sample.slice(from, to) });
      }
    });
    return {
      hiddenRanges,
      hiddenSlices: hiddenRanges.map((r) => r.text),
      classes,
    };
  };

  // Cursor placed on final plain line -> all markdown delimiters off-cursor are hidden
  const offCursor = collectDecos(sample.length);
  assert.ok(offCursor.hiddenSlices.includes("# "));
  assert.ok(offCursor.hiddenSlices.includes("**"));
  assert.ok(offCursor.hiddenSlices.includes("*"));
  assert.ok(offCursor.hiddenSlices.includes("~~"));
  assert.ok(offCursor.hiddenSlices.includes("`"));
  assert.ok(offCursor.hiddenSlices.includes("> "));
  // Fenced code backticks MUST stay visible (never hidden)
  assert.equal(offCursor.hiddenSlices.includes("```"), false);
  assert.ok(offCursor.classes.includes("cm-md-h1"));
  assert.ok(offCursor.classes.includes("cm-md-strong"));
  assert.ok(offCursor.classes.includes("cm-md-em"));
  assert.ok(offCursor.classes.includes("cm-md-strike"));
  assert.ok(offCursor.classes.includes("cm-md-inline-code"));
  assert.ok(offCursor.classes.includes("cm-md-quote-line"));
  assert.ok(offCursor.classes.includes("cm-md-code-line"));

  // Cursor inside `**粗体**` -> its `**` markers revealed while off-cursor `***嵌套***` stays hidden
  const boldStart = sample.indexOf("**粗体**");
  const boldEnd = boldStart + "**粗体**".length;
  const onBold = collectDecos(boldStart + 3);
  assert.equal(
    onBold.hiddenRanges.some((r) => r.from >= boldStart && r.to <= boldEnd),
    false,
  );
  assert.ok(onBold.hiddenRanges.some((r) => r.from > boldEnd && r.text === "**"));
  assert.ok(onBold.classes.includes("cm-md-syntax-mark"));

  // Cursor on heading line -> `# ` revealed
  const onHeading = collectDecos(3);
  assert.equal(onHeading.hiddenSlices.includes("# "), false);
});

test("inlineNodeDecorationsField replaces sentinel tokens with stable InlineNodeWidgets", () => {
  const noopBridge = {
    onInspect: () => {},
    onExpand: () => {},
    onRemove: () => {},
  };
  const pasteNode = createPastedTextNode("a\nb\nc\nd\ne\nf", "p_widget");
  const token = createSentinelToken("p_widget");
  const text = `前 ${token} 后`;

  const decos = buildInlineNodeDecorations(
    text,
    { p_widget: pasteNode },
    false,
    noopBridge,
  );
  const spans: Array<{ from: number; to: number; widget: unknown }> = [];
  decos.between(0, text.length, (from, to, deco) => {
    spans.push({
      from,
      to,
      widget: (deco.spec as { widget?: unknown }).widget,
    });
  });

  assert.equal(spans.length, 1);
  assert.equal(spans[0]?.from, 2);
  assert.equal(spans[0]?.to, 2 + token.length);
  assert.ok(spans[0]?.widget instanceof InlineNodeWidget);

  // Widget equality stays stable across re-instantiation with identical visual metadata
  const w1 = new InlineNodeWidget(pasteNode, false, noopBridge);
  const w2 = new InlineNodeWidget({ ...pasteNode }, false, noopBridge);
  const w3 = new InlineNodeWidget(pasteNode, true, noopBridge);
  assert.equal(w1.eq(w2), true);
  assert.equal(w1.eq(w3), false);

  // StateField updates cleanly via setInlineNodesEffect
  const state0 = EditorState.create({
    doc: text,
    extensions: [createInlineNodeExtension(noopBridge)],
  });
  const state1 = state0.update({
    effects: setInlineNodesEffect.of({ p_widget: pasteNode }),
  }).state;
  assert.deepEqual(state1.field(inlineNodesField).p_widget, pasteNode);
});

test("MarkdownComposerEditor is SSR-safe and composer-editor.css adheres to Zed × Linear editorial rules", () => {
  assert.ok(MarkdownComposerEditor);
  const html = renderToStaticMarkup(
    React.createElement(MarkdownComposerEditor, {
      value: createEmptyComposerDocument(),
      onChange: () => {},
      onSubmit: () => {},
      placeholder: "输入消息…",
      dataTestId: "composer-input",
    }),
  );
  assert.match(html, /class="metis-cm-root"/);

  const cssPath = fileURLToPath(
    new URL("../renderer/styles/composer-editor.css", import.meta.url),
  );
  const css = readFileSync(cssPath, "utf8");
  assert.match(css, /\.cm-editor\.cm-focused[\s\S]*outline:\s*none/);
  assert.match(css, /\.cm-crease\s*\{[\s\S]*border-radius:\s*4px/);
  assert.match(css, /text-autospace:\s*normal/);
  assert.match(css, /line-break:\s*strict/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
  // Anti-pill rule: never use 999px pill radius in composer-editor.css
  assert.equal(/border-radius:\s*999px/.test(css), false);
});
