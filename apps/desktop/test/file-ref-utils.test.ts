import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  parseFileReferenceHref,
  parseInlineCodeFileRef,
  resolveFileRefForWorkspace,
  resolveUniqueWorkspaceFilePath,
} from "../renderer/bridge/path-utils.ts";
import type { SessionItem } from "../renderer/bridge/types.ts";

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

const { MarkdownBody, markdownUrlTransform } = await import(
  "../renderer/components/MarkdownBody.tsx"
);
const { SessionMediaAttachmentGrid } = await import(
  "../renderer/components/MediaAttachments.tsx"
);
const { FloatingComposer } = await import(
  "../renderer/components/FloatingComposer.tsx"
);
const { KeyboardProvider } = await import(
  "../renderer/keyboard/context.tsx"
);
const { MetisBridgeProvider } = await import(
  "../renderer/bridge/context.tsx"
);
const { ConversationPane } = await import(
  "../renderer/components/ConversationPane.tsx"
);
const { parseSerializedPromptContext, serializePromptWithAttachments } =
  await import("../renderer/bridge/context-serialization.ts");

test("parseFileReferenceHref parses file://, POSIX, Windows, and relative paths with line ranges", () => {
  assert.deepEqual(
    parseFileReferenceHref("file:///home/user/metis/apps/desktop/App.tsx#L10-L20"),
    {
      rawPath: "/home/user/metis/apps/desktop/App.tsx",
      startLine: 10,
      endLine: 20,
    },
  );
  assert.deepEqual(
    parseFileReferenceHref("file:///Users/alice/My%20Project/src/a%20b.ts#L42"),
    {
      rawPath: "/Users/alice/My Project/src/a b.ts",
      startLine: 42,
    },
  );
  assert.deepEqual(
    parseFileReferenceHref("file:///C:/Users/dev/My%20Repo/src/index.ts#L10-20"),
    {
      rawPath: "C:/Users/dev/My Repo/src/index.ts",
      startLine: 10,
      endLine: 20,
    },
  );
  assert.deepEqual(
    parseFileReferenceHref("file://localhost/tmp/notes.md:15"),
    {
      rawPath: "/tmp/notes.md",
      startLine: 15,
    },
  );
  assert.deepEqual(
    parseFileReferenceHref("/abs/path/to/file.ts:42:8"),
    {
      rawPath: "/abs/path/to/file.ts",
      startLine: 42,
    },
  );
  assert.deepEqual(
    parseFileReferenceHref("C:\\Users\\dev\\repo\\src\\main.ts:12-24"),
    {
      rawPath: "C:\\Users\\dev\\repo\\src\\main.ts",
      startLine: 12,
      endLine: 24,
    },
  );
  assert.deepEqual(
    parseFileReferenceHref("C:/Users/dev/repo/src/main.ts#L8"),
    {
      rawPath: "C:/Users/dev/repo/src/main.ts",
      startLine: 8,
    },
  );
  assert.deepEqual(parseFileReferenceHref("src/foo.ts"), {
    rawPath: "src/foo.ts",
  });
  assert.deepEqual(parseFileReferenceHref("./foo.ts:10"), {
    rawPath: "./foo.ts",
    startLine: 10,
  });
  assert.deepEqual(parseFileReferenceHref("../foo.ts#L10-20"), {
    rawPath: "../foo.ts",
    startLine: 10,
    endLine: 20,
  });
  assert.deepEqual(parseFileReferenceHref("README.md"), {
    rawPath: "README.md",
  });
  assert.deepEqual(parseFileReferenceHref("README.md:42"), {
    rawPath: "README.md",
    startLine: 42,
  });
});

test("parseFileReferenceHref rejects web URLs, anchors, and dangerous protocols", () => {
  for (const rejected of [
    "",
    "   ",
    "#heading",
    "#L10",
    "http://example.com/src/foo.ts",
    "https://github.com/org/repo/blob/main/README.md#L10",
    "mailto:dev@example.com",
    "javascript:alert(1)",
    "java\nscript:alert(1)",
    "vbscript:msgbox(1)",
    "data:text/html,<script>alert(1)</script>",
    "vscode://file/home/user/foo.ts",
    "custom:opaque-value",
    "src/dir/",
    ".",
    "..",
  ]) {
    assert.equal(
      parseFileReferenceHref(rejected),
      null,
      `Expected null for href: ${JSON.stringify(rejected)}`,
    );
  }
});

test("parseInlineCodeFileRef matches realistic file citations and avoids false positives", () => {
  // Positive cases
  assert.deepEqual(parseInlineCodeFileRef("src/foo/bar.ts"), {
    rawPath: "src/foo/bar.ts",
  });
  assert.deepEqual(parseInlineCodeFileRef("apps/desktop/renderer/App.tsx:42"), {
    rawPath: "apps/desktop/renderer/App.tsx",
    startLine: 42,
  });
  assert.deepEqual(
    parseInlineCodeFileRef("apps/desktop/renderer/App.tsx:42:8"),
    {
      rawPath: "apps/desktop/renderer/App.tsx",
      startLine: 42,
    },
  );
  assert.deepEqual(parseInlineCodeFileRef("package.json"), {
    rawPath: "package.json",
  });
  assert.deepEqual(parseInlineCodeFileRef("README.md"), {
    rawPath: "README.md",
  });
  assert.deepEqual(parseInlineCodeFileRef("Dockerfile"), {
    rawPath: "Dockerfile",
  });
  assert.deepEqual(parseInlineCodeFileRef(".node-version"), {
    rawPath: ".node-version",
  });
  assert.deepEqual(parseInlineCodeFileRef("/abs/path/file.ts#L10-L20"), {
    rawPath: "/abs/path/file.ts",
    startLine: 10,
    endLine: 20,
  });
  assert.deepEqual(
    parseInlineCodeFileRef("C:\\repo\\src\\index.tsx:10-20"),
    {
      rawPath: "C:\\repo\\src\\index.tsx",
      startLine: 10,
      endLine: 20,
    },
  );
  assert.deepEqual(parseInlineCodeFileRef("./scripts/check.mjs"), {
    rawPath: "./scripts/check.mjs",
  });

  // Negative cases (must not false-positive)
  for (const rejected of [
    "ConversationPane",
    "handleScroll",
    "123",
    "1.2.3",
    "v2.0.1",
    "127.0.0.1:8080",
    "--no-emit",
    "-rf",
    "--config=tsconfig.json",
    "pnpm run ci",
    "git status",
    "https://example.com/a.ts",
    "http://localhost:3000/app.tsx",
    "mailto:a@b.com",
    "el.scrollTop",
    "console.log",
    "process.env",
    "Math.floor",
    "true/false",
    "read/write",
    "1/2",
    "@metis/desktop",
    "application/json",
    "node:test",
    "//comment/path.ts",
    "foo/bar/",
    "#L10",
  ]) {
    assert.equal(
      parseInlineCodeFileRef(rejected),
      null,
      `Expected null for inline code: ${JSON.stringify(rejected)}`,
    );
  }
});

test("resolveFileRefForWorkspace resolves POSIX, macOS, Windows, URL-encoded, and traversal paths", () => {
  // POSIX inside workspace
  assert.deepEqual(
    resolveFileRefForWorkspace(
      "/home/dev/metis/apps/desktop/renderer/App.tsx",
      "/home/dev/metis",
    ),
    { kind: "workspace", relativePath: "apps/desktop/renderer/App.tsx" },
  );

  // file:// URL with encoded spaces inside workspace
  assert.deepEqual(
    resolveFileRefForWorkspace(
      "file:///Users/alice/My%20Projects/metis/docs/my%20note.md",
      "/Users/alice/My Projects/metis",
    ),
    { kind: "workspace", relativePath: "docs/my note.md" },
  );

  // Relative path with ./ and inner ..
  assert.deepEqual(
    resolveFileRefForWorkspace(
      "./apps/desktop/../desktop/renderer/App.tsx",
      "/home/dev/metis",
    ),
    { kind: "workspace", relativePath: "apps/desktop/renderer/App.tsx" },
  );

  // Sibling prefix trap (`/home/dev/metis-other` must NOT match `/home/dev/metis`)
  assert.deepEqual(
    resolveFileRefForWorkspace(
      "/home/dev/metis-other/README.md",
      "/home/dev/metis",
    ),
    { kind: "external", localPath: "/home/dev/metis-other/README.md" },
  );

  // ../ traversal escaping workspace
  assert.deepEqual(
    resolveFileRefForWorkspace("../../etc/hosts", "/home/dev/metis"),
    { kind: "external", localPath: "/home/etc/hosts" },
  );

  // Windows path inside workspace (case-insensitive drive & folder match, preserving relative casing)
  assert.deepEqual(
    resolveFileRefForWorkspace(
      "c:\\users\\dev\\metis\\apps\\desktop\\App.tsx",
      "C:\\Users\\Dev\\Metis",
    ),
    { kind: "workspace", relativePath: "apps/desktop/App.tsx" },
  );

  // Windows file:// URL outside workspace
  assert.deepEqual(
    resolveFileRefForWorkspace(
      "file:///D:/Shared/spec.pdf",
      "C:\\Users\\Dev\\Metis",
    ),
    { kind: "external", localPath: "D:/Shared/spec.pdf" },
  );

  // Relative path with no workspaceCwd
  assert.deepEqual(resolveFileRefForWorkspace("./src/index.ts"), {
    kind: "workspace",
    relativePath: "src/index.ts",
  });
  assert.deepEqual(resolveFileRefForWorkspace("../outside.ts"), {
    kind: "external",
    localPath: "../outside.ts",
  });
});

test("resolveUniqueWorkspaceFilePath matches exact path or unique basename", () => {
  const files = [
    "README.md",
    "apps/desktop/renderer/App.tsx",
    "apps/desktop/test/index.ts",
    "packages/server/src/index.ts",
  ];
  assert.equal(resolveUniqueWorkspaceFilePath("README.md", files), "README.md");
  assert.equal(
    resolveUniqueWorkspaceFilePath("App.tsx", files),
    "apps/desktop/renderer/App.tsx",
  );
  // Ambiguous basename returns null
  assert.equal(resolveUniqueWorkspaceFilePath("index.ts", files), null);
  assert.equal(resolveUniqueWorkspaceFilePath("missing.ts", files), null);
});

test("MarkdownBody renders clickable file links & inline code refs while blocking dangerous schemes", () => {
  const fakeNode = { type: "element", tagName: "a", properties: {}, children: [] } as never;
  assert.equal(
    markdownUrlTransform("file:///home/dev/app.ts#L10", "href", fakeNode),
    "file:///home/dev/app.ts#L10",
  );
  assert.equal(
    markdownUrlTransform("C:/repo/src/a.ts:12", "href", fakeNode),
    "C:/repo/src/a.ts:12",
  );
  assert.equal(
    markdownUrlTransform("README.md:42", "href", fakeNode),
    "README.md:42",
  );
  assert.equal(
    markdownUrlTransform("javascript:alert(1)", "href", fakeNode),
    "",
  );
  assert.equal(
    markdownUrlTransform("data:text/html,evil", "href", fakeNode),
    "",
  );

  const md = [
    "See [App](file:///home/dev/metis/apps/desktop/App.tsx#L10-L20),",
    "[Guide](docs/guide.md:5),",
    "[External](https://example.com),",
    "[Linked Code](`src/linked.ts`),",
    "and [`src/wrapped.ts`](src/wrapped.ts).",
    "",
    "Also inspect `apps/desktop/renderer/App.tsx:42` and `package.json`,",
    "but not `console.log` or `1.2.3` or `--no-emit`.",
    "",
    "[Bad](javascript:alert(1))",
  ].join("\n");

  const html = renderToStaticMarkup(
    React.createElement(MarkdownBody, {
      content: md,
      onOpenFile: () => {},
    }),
  );

  // File links rendered with md-file-link and without target="_blank"
  assert.ok(
    html.includes(
      'class="md-file-link" title="打开文件 /home/dev/metis/apps/desktop/App.tsx:10-20" data-file-ref="/home/dev/metis/apps/desktop/App.tsx"',
    ),
  );
  assert.ok(html.includes('data-file-ref="docs/guide.md"'));
  // External link keeps target="_blank"
  assert.ok(
    html.includes(
      'href="https://example.com" target="_blank" rel="noreferrer noopener"',
    ),
  );
  // Inline code file citations rendered as clickable buttons
  assert.ok(
    html.includes(
      'class="md-inline-code md-inline-code-link mono" title="打开文件 apps/desktop/renderer/App.tsx:42" data-file-ref="apps/desktop/renderer/App.tsx"',
    ),
  );
  assert.ok(html.includes('data-file-ref="package.json"'));
  // Non-file inline code stays plain <code>
  assert.ok(html.includes('<code class="md-inline-code mono">console.log</code>'));
  assert.ok(html.includes('<code class="md-inline-code mono">1.2.3</code>'));
  assert.ok(html.includes('<code class="md-inline-code mono">--no-emit</code>'));
  // Inline code inside a markdown link must NOT nest a <button> inside <a>
  assert.ok(
    html.includes(
      'data-file-ref="src/wrapped.ts"><code class="md-inline-code mono">src/wrapped.ts</code></a>',
    ),
  );
  // Dangerous javascript: URL stripped
  assert.ok(!html.includes("javascript:alert"));
});

test("SessionMediaAttachmentGrid and FloatingComposer render clickable file chips when open handler & path exist", () => {
  const mediaHtml = renderToStaticMarkup(
    React.createElement(SessionMediaAttachmentGrid, {
      attachments: [
        { id: "f1", kind: "file", name: "docs/spec.md", bytes: 1024 },
      ],
      onOpenFile: () => {},
    }),
  );
  assert.ok(
    mediaHtml.includes(
      '<button type="button" class="msg-file-chip clickable mono" data-testid="message-file-chip"',
    ),
  );

  const session: SessionItem = {
    id: "s-1",
    title: "Test",
    hostId: "local",
    hostName: "本机",
    isRemote: false,
    project: "metis",
    cwd: "/home/dev/metis",
    branch: "main",
    status: "idle",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    model: "deepseek-chat",
    telemetry: {
      hostName: "本机",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: "0",
    },
  };

  const composerHtml = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(FloatingComposer, {
        session,
        disabled: false,
        workspaceFiles: ["docs/spec.md", "README.md"],
        draftOverride: {
          text: "",
          attachments: [
            {
              id: "uf-1",
              kind: "uploaded_file",
              label: "spec.md",
              fileName: "spec.md",
              bytes: 2048,
            },
          ],
          nonce: 1,
        },
        onOpenFile: () => {},
        onSend: () => {},
        onStop: () => {},
      }),
    ),
  );
  assert.ok(composerHtml.includes('data-testid="composer-file-chip"'));
  assert.ok(composerHtml.includes('data-testid="composer-file-chip-open"'));
  assert.ok(composerHtml.includes('title="打开 docs/spec.md"'));
  assert.ok(composerHtml.includes('aria-label="移除 spec.md"'));
});

test("ConversationPane direct-jumps history-reloaded file_ref, threads onOpenFile, and guards completed turn footer", () => {
  const serialized = serializePromptWithAttachments("请查看这两个附件", [
    {
      id: "f-1",
      kind: "file",
      label: "App.tsx",
      filePath: "apps/desktop/renderer/App.tsx",
    },
    {
      id: "fs-1",
      kind: "file_snippet",
      label: "FilesView.tsx:10-20",
      filePath: "apps/desktop/renderer/components/FilesView.tsx",
      startLine: 10,
      endLine: 20,
      content: "export function FilesView() { return null; }",
    },
  ]);
  const reloaded = parseSerializedPromptContext(serialized);
  assert.equal(reloaded.attachments.length, 2);
  // Confirm history reload populates detail === filePath on file_ref
  assert.equal(
    reloaded.attachments[0]?.detail,
    "apps/desktop/renderer/App.tsx",
  );

  const session: SessionItem = {
    id: "s-conv",
    title: "Conv Test",
    hostId: "local",
    hostName: "本机",
    isRemote: false,
    project: "metis",
    cwd: "/home/dev/metis",
    branch: "main",
    status: "running",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    model: "deepseek-chat",
    telemetry: {
      hostName: "本机",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: "0",
    },
  };

  const snapshot = {
    isLiveMode: false,
    hosts: [
      {
        id: "local",
        name: "本机",
        isLocal: true,
        status: "online",
        projects: ["metis"],
      },
    ],
    sessions: [session],
    activeSessionId: session.id,
    messagesBySession: {
      [session.id]: [
        {
          id: "u-1",
          seq: 1,
          role: "user" as const,
          content: reloaded.text,
          attachments: reloaded.attachments,
          timestamp: "12:00",
        },
        {
          id: "a-1",
          seq: 2,
          role: "assistant" as const,
          content: "查看 [App](apps/desktop/renderer/App.tsx#L42) 和 `package.json`。",
          elapsedMs: 420,
          streaming: false,
          timestamp: "12:00",
        },
        {
          id: "sc-1",
          seq: 3,
          role: "user" as const,
          content: "",
          systemContext: {
            label: "子代理通知 · Worker 1",
            detail: "子代理已完成",
          },
          timestamp: "12:01",
        },
      ],
    },
    pendingApprovalsBySession: {},
    pendingQuestionsBySession: {},
    queuedMessagesBySession: {},
    sessionErrorsBySession: {},
    modelCatalogByNode: {},
    providersByNode: {},
    effortByModel: {},
    gitStatusByCwd: {},
    mcpServersByNode: {},
    terminals: [],
  } as never;

  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { search: "" },
    addEventListener: () => {},
    removeEventListener: () => {},
    setTimeout,
    clearTimeout,
  };
  let paneHtml = "";
  try {
    paneHtml = renderToStaticMarkup(
      React.createElement(
        MetisBridgeProvider,
        { bridge: { getWorkspaceFiles: async () => [] } as never },
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(ConversationPane, {
            snapshot,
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
            onJumpToAttachment: () => {},
            onOpenFile: () => {},
          }),
        ),
      ),
    );
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }

  // History-reloaded file_ref chip jumps directly (no aria-expanded preview toggle)
  assert.ok(
    paneHtml.includes(
      'class="msg-user-att-chip clickable mono " title="跳转到 apps/desktop/renderer/App.tsx"',
    ),
  );
  // Snippet chip remains expandable
  assert.ok(
    paneHtml.includes(
      'aria-expanded="false" title="apps/desktop/renderer/components/FilesView.tsx:10-20"',
    ),
  );
  // Assistant markdown file link & inline code ref are wired via onOpenFile
  assert.ok(paneHtml.includes('data-file-ref="apps/desktop/renderer/App.tsx"'));
  assert.ok(paneHtml.includes('data-file-ref="package.json"'));
  // Completed assistant turn before systemContext stays completed (`<1s`) and does NOT show running dot
  assert.ok(paneHtml.includes("&lt;1s · 12:00"));
  assert.ok(!paneHtml.includes("msg-footer-running"));
});

test("resolveFileRefForWorkspace treats ~/ paths as external and MarkdownBody strips file:// when onOpenFile is omitted", () => {
  assert.deepEqual(
    resolveFileRefForWorkspace("~/.metis/config.json", "/home/alice/metis"),
    { kind: "external", localPath: "~/.metis/config.json" },
  );

  const htmlWithoutHandler = renderToStaticMarkup(
    React.createElement(MarkdownBody, {
      content: "See [cfg](file:///etc/passwd) and [ok](https://example.com)",
    }),
  );
  assert.ok(!htmlWithoutHandler.includes("file:///etc/passwd"));
  assert.ok(htmlWithoutHandler.includes('href="https://example.com"'));
});
