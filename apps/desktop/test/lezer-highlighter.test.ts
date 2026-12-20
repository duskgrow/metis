import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type {
  HighlightTokenClass,
  HighlightTokenLine,
} from "../renderer/components/code-surface/code-surface-port.ts";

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
    if (url.endsWith(".tsx") && url.includes("/renderer/")) {
      const filePath = fileURLToPath(url);
      const source = readFileSync(filePath, "utf8");
      const compiled = ts.transpileModule(source, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2023,
          jsx: ts.JsxEmit.ReactJSX,
          verbatimModuleSyntax: false,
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
  HIGHLIGHT_MAX_CHARS,
  HIGHLIGHT_MAX_LINES,
  clearHighlightTokenCache,
  highlightLines,
  highlightLinesSync,
  isLanguageLoaded,
  lezerCodeSurfacePort,
  preloadLanguage,
  resolveCodeLanguage,
} = await import("../renderer/components/code-surface/lezer-highlighter.ts");

const { CodeSurface, renderHighlightedLineTokens } = await import(
  "../renderer/components/code-surface/CodeSurface.tsx"
);

const { buildDiffHunkCodeStreams } = await import(
  "../renderer/components/DiffView.tsx"
);

function reconstructCode(lines: readonly HighlightTokenLine[]): string {
  return lines
    .map((line) => line.map((token) => token.text).join(""))
    .join("\n");
}

function collectTokenClasses(
  lines: readonly HighlightTokenLine[],
): Set<HighlightTokenClass> {
  const classes = new Set<HighlightTokenClass>();
  for (const line of lines) {
    for (const token of line) {
      classes.add(token.cls);
    }
  }
  return classes;
}

test("resolveCodeLanguage resolves 30+ fenced tags, extensions, and special filenames cleanly", () => {
  const cases: readonly [string, string][] = [
    ["ts", "typescript"],
    ["tsx", "tsx"],
    ["js", "javascript"],
    ["jsx", "jsx"],
    ["py", "python"],
    ["python", "python"],
    ["rs", "rust"],
    ["rust", "rust"],
    ["go", "go"],
    ["c++", "cpp"],
    ["cpp", "cpp"],
    ["c#", "csharp"],
    ["csharp", "csharp"],
    ["java", "java"],
    ["kotlin", "kotlin"],
    ["swift", "swift"],
    ["ruby", "ruby"],
    ["sh", "shell"],
    ["bash", "shell"],
    ["zsh", "shell"],
    ["shell", "shell"],
    ["ps1", "powershell"],
    ["powershell", "powershell"],
    ["sql", "sql"],
    ["json", "json"],
    ["jsonc", "jsonc"],
    ["yaml", "yaml"],
    ["yml", "yaml"],
    ["toml", "toml"],
    ["html", "html"],
    ["xml", "xml"],
    ["css", "css"],
    ["scss", "scss"],
    ["less", "less"],
    ["md", "markdown"],
    ["markdown", "markdown"],
    ["diff", "diff"],
    ["dockerfile", "dockerfile"],
    ["Dockerfile", "dockerfile"],
    ["deploy/Dockerfile.prod", "dockerfile"],
    ["Makefile", "makefile"],
    ["build/GNUmakefile", "makefile"],
    ["cmake", "cmake"],
    ["CMakeLists.txt", "cmake"],
    ["lua", "lua"],
    ["proto", "protobuf"],
    ["graphql", "graphql"],
    ["nix", "nix"],
    ["vue", "vue"],
    ["svelte", "svelte"],
    ["php", "php"],
    ["src/foo.tsx", "tsx"],
    ["Cargo.toml", "toml"],
    ["main.rs", "rust"],
    ["query.sql", "sql"],
    ["script.py", "python"],
    ["patch.diff", "diff"],
    ["scripts/boot.mjs", "javascript"],
    ["scripts/legacy.cjs", "javascript"],
    ["src/types.mts", "typescript"],
    ["src/types.cts", "typescript"],
    ["/home/user/.zshrc", "shell"],
    ["C:\\repo\\src\\main.rs:42", "rust"],
    ["tsconfig.renderer.json", "jsonc"],
    ["settings.jsonc", "jsonc"],
    ["language-typescript", "typescript"],
  ];

  for (const [input, expectedId] of cases) {
    const resolved = resolveCodeLanguage(input);
    assert.ok(resolved, `expected language match for ${JSON.stringify(input)}`);
    assert.equal(
      resolved.id,
      expectedId,
      `expected ${JSON.stringify(input)} -> ${expectedId}, got ${resolved.id}`,
    );
    assert.ok(resolved.label.length > 0);
  }

  for (const plain of ["", "   ", "text", "plain", "notes.txt", "foo.unknownext"]) {
    assert.equal(
      resolveCodeLanguage(plain),
      null,
      `expected null for ${JSON.stringify(plain)}`,
    );
  }
  assert.equal(resolveCodeLanguage(undefined), null);
  assert.equal(resolveCodeLanguage(null), null);
});

test("highlightLines async + highlightLinesSync cache parity across TypeScript, Rust, Python, Go, JSON, Bash, and Diff", async () => {
  clearHighlightTokenCache();

  const samples: readonly {
    readonly lang: string;
    readonly code: string;
    readonly expectClasses: readonly HighlightTokenClass[];
  }[] = [
    {
      lang: "src/app.ts",
      code: [
        "export interface Config { readonly count: number; }",
        "export function greet(name: string): string {",
        "  // greeting helper",
        '  return `hello ${name}` + String(42);',
        "}",
      ].join("\n"),
      expectClasses: ["keyword", "type", "function", "comment", "string", "number"],
    },
    {
      lang: "main.rs",
      code: [
        "fn main() {",
        "    let total: usize = 128;",
        '    println!("count = {}", total); // print',
        "}",
      ].join("\n"),
      expectClasses: ["keyword", "type", "function", "number", "string", "comment"],
    },
    {
      lang: "script.py",
      code: [
        "def compute(n: int) -> int:",
        "    # compute sum",
        '    label = "ok"',
        "    return n + 10",
      ].join("\n"),
      expectClasses: ["keyword", "function", "comment", "string", "number"],
    },
    {
      lang: "main.go",
      code: [
        "package main",
        "func run() int {",
        '    var msg string = "ready"',
        "    // return status",
        "    return 200",
        "}",
      ].join("\n"),
      expectClasses: ["keyword", "function", "type", "string", "comment", "number"],
    },
    {
      lang: "package.json",
      code: '{\n  "name": "metis",\n  "version": 3,\n  "private": true\n}',
      expectClasses: ["property", "string", "number"],
    },
    {
      lang: "deploy.zsh",
      code: [
        "#!/usr/bin/env bash",
        "# run build",
        'export TARGET="desktop"',
        'if [ -n "$TARGET" ]; then echo 1; fi',
      ].join("\n"),
      expectClasses: ["keyword", "string", "comment", "number"],
    },
    {
      lang: "patch.diff",
      code: [
        "--- a/src/app.ts",
        "+++ b/src/app.ts",
        "@@ -1,2 +1,2 @@",
        "-const a = 1;",
        "+const a = 2;",
      ].join("\n"),
      expectClasses: ["deleted", "inserted", "meta"],
    },
  ];

  // Verify cold language returns null from sync path until preloaded/highlighted
  assert.equal(isLanguageLoaded("go"), false);
  assert.equal(highlightLinesSync("package main", "go"), null);

  for (const sample of samples) {
    const asyncLines = await highlightLines(sample.code, sample.lang);
    assert.equal(
      asyncLines.length,
      sample.code.split("\n").length,
      `${sample.lang}: line count parity`,
    );
    assert.equal(
      reconstructCode(asyncLines),
      sample.code,
      `${sample.lang}: exact character preservation`,
    );

    const classes = collectTokenClasses(asyncLines);
    for (const expectedCls of sample.expectClasses) {
      assert.ok(
        classes.has(expectedCls),
        `${sample.lang}: expected semantic token class "${expectedCls}", got [${Array.from(classes).join(", ")}]`,
      );
    }

    // Now sync lookup MUST hit the loaded parser + LRU cache immediately
    const syncLines = highlightLinesSync(sample.code, sample.lang);
    assert.ok(syncLines, `${sample.lang}: expected sync result after async load`);
    assert.deepEqual(syncLines, asyncLines);
  }

  // Verify port object delegates cleanly
  assert.equal(lezerCodeSurfacePort.resolveLanguage("Cargo.toml")?.id, "toml");
  assert.equal(await lezerCodeSurfacePort.preloadLanguage("toml"), true);
  assert.equal(isLanguageLoaded("Cargo.toml"), true);
  assert.equal(await lezerCodeSurfacePort.preloadLanguage("notes.txt"), false);
});

test("highlightLines handles custom StreamLanguages (JSONC, Makefile, GraphQL, Nix) and Svelte synchronously/cleanly", async () => {
  const jsonc = '{\n  // comment\n  "strict": true,\n  "target": "ES2023"\n}';
  const jsoncSync = highlightLinesSync(jsonc, "tsconfig.json");
  assert.ok(jsoncSync, "JSONC should be available synchronously");
  assert.equal(jsoncSync.length, 5);
  assert.equal(reconstructCode(jsoncSync), jsonc);
  const jsoncClasses = collectTokenClasses(jsoncSync);
  assert.ok(jsoncClasses.has("comment"));
  assert.ok(jsoncClasses.has("property"));
  assert.ok(jsoncClasses.has("string"));
  assert.ok(jsoncClasses.has("number"));

  const makefile = "# build target\n.PHONY: test\ntest:\n\t$(NODE) --test";
  const makeSync = highlightLinesSync(makefile, "Makefile");
  assert.ok(makeSync, "Makefile should be available synchronously");
  assert.equal(makeSync.length, 4);
  assert.equal(reconstructCode(makeSync), makefile);
  assert.ok(collectTokenClasses(makeSync).has("comment"));

  const gql = "query GetUser($id: ID!) {\n  # load user\n  user(id: $id) { name }\n}";
  const gqlSync = highlightLinesSync(gql, "schema.graphql");
  assert.ok(gqlSync, "GraphQL should be available synchronously");
  assert.equal(reconstructCode(gqlSync), gql);
  assert.ok(collectTokenClasses(gqlSync).has("keyword"));
  assert.ok(collectTokenClasses(gqlSync).has("type"));

  const nix = "{ pkgs }: let x = 42; in { # note\n  name = \"metis\";\n}";
  const nixSync = highlightLinesSync(nix, "flake.nix");
  assert.ok(nixSync, "Nix should be available synchronously");
  assert.equal(reconstructCode(nixSync), nix);
  assert.ok(collectTokenClasses(nixSync).has("keyword"));
  assert.ok(collectTokenClasses(nixSync).has("string"));

  const svelte = '<script>const n = 1;</script>\n<button>{n}</button>';
  const svelteLines = await highlightLines(svelte, "App.svelte");
  assert.equal(svelteLines.length, 2);
  assert.equal(reconstructCode(svelteLines), svelte);
  assert.ok(collectTokenClasses(svelteLines).has("tag"));
  assert.ok(collectTokenClasses(svelteLines).has("keyword"));
});

test("multi-line strings, block comments, empty inputs, and trailing newlines preserve exact line splitting", async () => {
  const emptyLines = await highlightLines("", "ts");
  assert.deepEqual(emptyLines, [[]]);

  const onlyNewlines = await highlightLines("\n\n", "ts");
  assert.equal(onlyNewlines.length, 3);
  assert.deepEqual(onlyNewlines, [[], [], []]);

  const multiLineTs = [
    "const tpl = `first line",
    "second line inside template",
    "third line`;",
    "/* block start",
    "   middle comment line",
    "   block end */",
    "",
    "const ok = 1;",
  ].join("\n");

  const lines = await highlightLines(multiLineTs, "ts");
  assert.equal(lines.length, multiLineTs.split("\n").length);
  assert.equal(reconstructCode(lines), multiLineTs);

  // Line 1 (middle of template literal) must stay "string"
  assert.deepEqual(lines[1], [{ text: "second line inside template", cls: "string" }]);
  // Line 4 (middle of block comment) must stay "comment"
  assert.deepEqual(lines[4], [{ text: "   middle comment line", cls: "comment" }]);
  // Line 6 (empty line) must be []
  assert.deepEqual(lines[6], []);
  // Line 7 (after block comment) resumes code highlighting
  assert.ok(lines[7]!.some((t) => t.cls === "keyword" && t.text === "const"));
  assert.ok(lines[7]!.some((t) => t.cls === "number" && t.text === "1"));
});

test("huge-file guard caps parse work while preserving 1:1 line count parity", async () => {
  await preloadLanguage("ts");

  // Exceeds HIGHLIGHT_MAX_LINES (5,000)
  const totalLines = HIGHLIGHT_MAX_LINES + 120;
  const manyLines = Array.from(
    { length: totalLines },
    (_, i) => `const v${i} = ${i};`,
  ).join("\n");
  const highlightedMany = await highlightLines(manyLines, "ts");
  assert.equal(highlightedMany.length, totalLines);
  assert.equal(reconstructCode(highlightedMany), manyLines);
  // Early lines are syntax-highlighted
  assert.ok(highlightedMany[0]!.some((t) => t.cls === "keyword"));
  // Suffix lines beyond cap fall back gracefully to plain
  assert.deepEqual(highlightedMany[totalLines - 1], [
    { text: `const v${totalLines - 1} = ${totalLines - 1};`, cls: "plain" },
  ]);

  // Single-line minified file exceeding HIGHLIGHT_MAX_CHARS falls back immediately without throwing
  const hugeSingleLine = `const a="${"x".repeat(HIGHLIGHT_MAX_CHARS + 1024)}";`;
  const singleLineResult = await highlightLines(hugeSingleLine, "ts");
  assert.equal(singleLineResult.length, 1);
  assert.equal(reconstructCode(singleLineResult), hugeSingleLine);
});

test("buildDiffHunkCodeStreams isolates old-side and new-side syntax context for coherent multi-line comments", async () => {
  const streams = buildDiffHunkCodeStreams([
    { type: "context", content: "/* header" },
    { type: "del", content: "   old closing */" },
    { type: "add", content: "   new closing */" },
    { type: "context", content: "const done = true;" },
  ]);

  assert.equal(streams.hasNewLines, true);
  assert.equal(streams.hasDelLines, true);
  assert.equal(streams.oldCode, "/* header\n   old closing */\nconst done = true;");
  assert.equal(streams.newCode, "/* header\n   new closing */\nconst done = true;");

  const oldTokens = await highlightLines(streams.oldCode, "src/example.ts");
  const newTokens = await highlightLines(streams.newCode, "src/example.ts");

  // Deleted line (row 1 -> old index 1) stays comment
  assert.ok(
    oldTokens[streams.oldLineIndexByRow[1]!]!.every((t) => t.cls === "comment"),
  );
  // Added line (row 2 -> new index 1) stays comment
  assert.ok(
    newTokens[streams.newLineIndexByRow[2]!]!.every((t) => t.cls === "comment"),
  );
  // Trailing context line (row 3 -> new index 2) resumes keyword highlighting cleanly
  assert.ok(
    newTokens[streams.newLineIndexByRow[3]!]!.some(
      (t) => t.cls === "keyword" && t.text === "const",
    ),
  );
});

test("CodeSurface SSR renders highlighted tokens, startLine=42 numbering, query marks, collapse toggle, streaming indicator, and escapes HTML", async () => {
  await preloadLanguage("ts");

  const code = [
    'const answer = "<script>alert(1)</script>";',
    "export function run(n: number) {",
    "  return answer.length + n;",
    "}",
  ].join("\n");

  const html = renderToStaticMarkup(
    React.createElement(CodeSurface, {
      code,
      languageOrPath: "src/answer.ts",
      startLine: 42,
      showLineNumbers: true,
      streaming: true,
      highlightQuery: "answer",
    }),
  );

  assert.match(html, /data-testid="code-surface"/);
  assert.match(html, /data-language="TypeScript"/);
  assert.match(html, /data-streaming="true"/);
  assert.match(html, /data-line-number="42"/);
  assert.match(html, /data-line-number="43"/);
  assert.match(html, /data-line-number="44"/);
  assert.match(html, /data-line-number="45"/);
  assert.match(html, /class="metis-syn-keyword">const<\/span>/);
  assert.match(html, /class="metis-syn-function">run<\/span>/);
  assert.match(html, /<mark class="metis-code-match">answer<\/mark>/);
  assert.match(html, /metis-code-surface-row with-ln streaming-active/);
  // Never emit unescaped HTML from code contents (zero dangerouslySetInnerHTML)
  assert.equal(html.includes("<script>alert(1)</script>"), false);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);

  // Collapsed mode truncates visible rows and renders toggle
  const collapsedHtml = renderToStaticMarkup(
    React.createElement(CodeSurface, {
      code,
      languageOrPath: "ts",
      startLine: 42,
      showLineNumbers: true,
      maxCollapsedLines: 2,
    }),
  );
  assert.match(collapsedHtml, /data-line-number="42"/);
  assert.match(collapsedHtml, /data-line-number="43"/);
  assert.equal(collapsedHtml.includes('data-line-number="44"'), false);
  assert.match(collapsedHtml, /data-testid="code-surface-collapse-toggle"/);
  assert.match(collapsedHtml, /展开其余 2 行/);

  // Empty token line renders single space to preserve row height
  assert.equal(renderHighlightedLineTokens([], ""), " ");
});

test("workbench-panels.css defines dark and light OKLCH .metis-syn-* rules with --metis-syn-* fallbacks", () => {
  const css = readFileSync(
    fileURLToPath(
      new URL("../renderer/styles/workbench-panels.css", import.meta.url),
    ),
    "utf8",
  );

  const classes: readonly HighlightTokenClass[] = [
    "keyword",
    "string",
    "function",
    "type",
    "comment",
    "number",
    "operator",
    "property",
    "variable",
    "tag",
    "meta",
    "inserted",
    "deleted",
  ];

  for (const cls of classes) {
    assert.ok(
      css.includes(`.metis-syn-${cls}`),
      `missing dark rule .metis-syn-${cls}`,
    );
    assert.ok(
      css.includes(`[data-theme="light"] .metis-syn-${cls}`),
      `missing light rule .metis-syn-${cls}`,
    );
    assert.ok(
      css.includes(`var(--metis-syn-${cls},`),
      `missing --metis-syn-${cls} CSS variable fallback`,
    );
  }

  assert.match(css, /\.metis-code-surface\b/);
  assert.match(css, /@keyframes metis-code-stream-pulse/);
  assert.match(css, /prefers-reduced-motion:\s*reduce/);
});
