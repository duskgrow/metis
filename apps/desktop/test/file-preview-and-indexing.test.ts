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
  fetchWorkspaceFilesViaHttp,
  readHostFileViaHttp,
  readWorkspaceFileViaHttp,
} from "../dist/node-rpc-helpers.js";
import type {
  HostFileReadResult,
  RendererBridge,
  WorkspaceFileReadData,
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
  normalizeWorkspaceFiles,
  normalizeWorkspaceFilesResponse,
} = await import("../renderer/bridge/dsh-normalizers.ts");
const { createMarkdownImageResolver } = await import(
  "../renderer/bridge/markdown-image-resolver.ts"
);
const pathUtilsForIconCheck = await import("../renderer/bridge/path-utils.ts");
const { resolveUniqueWorkspaceFilePath } = pathUtilsForIconCheck;
const { createMockBridge } = await import("../renderer/bridge/mock-bridge.ts");
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const {
  buildFocusedFileTarget,
  createFilesCacheStore,
  recordFilesWorkspaceSignal,
} = await import("../renderer/components/FilesView.tsx");
const { ArtifactsPane, renderHeadingInline, resolveArtifactImageMatch } = await import(
  "../renderer/components/ArtifactsPane.tsx"
);
const { rankWorkspaceFileSuggestions } = await import(
  "../renderer/components/FloatingComposer.tsx"
);

// 1x1 transparent PNG
const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

test("buildFocusedFileTarget resolves relative Markdown links against baseDir and baseCwd", () => {
  // 1. Workspace subdirectory .md (`docs/guides/intro.md`)
  const sibling = buildFocusedFileTarget(
    { rawPath: "./arch.md", startLine: 12, endLine: 20 },
    "/repo",
    1,
    { baseDir: "docs/guides" },
  );
  assert.deepEqual(sibling, {
    path: "docs/guides/arch.md",
    startLine: 12,
    endLine: 20,
    nonce: 1,
  });

  const parentDoc = buildFocusedFileTarget(
    { rawPath: "../README.md" },
    "/repo",
    2,
    { baseDir: "docs/guides" },
  );
  assert.deepEqual(parentDoc, {
    path: "docs/README.md",
    nonce: 2,
  });

  const escapedWorkspace = buildFocusedFileTarget(
    { rawPath: "../../../outside.md" },
    "/repo",
    3,
    { baseDir: "docs/guides" },
  );
  assert.deepEqual(escapedWorkspace, {
    path: "/outside.md",
    external: true,
    nonce: 3,
  });

  // 2. External .md (`baseDir` is absolute parentDir)
  const externalSibling = buildFocusedFileTarget(
    { rawPath: "./diagram.png" },
    "/repo",
    4,
    { baseDir: "/Users/alice/notes/design" },
  );
  assert.deepEqual(externalSibling, {
    path: "/Users/alice/notes/design/diagram.png",
    external: true,
    nonce: 4,
  });

  // 3. Cross-repo Work item (`baseCwd` differs from active workspaceCwd)
  const crossRepo = buildFocusedFileTarget(
    { rawPath: "./spec.md", startLine: 8 },
    "/repo",
    5,
    { baseCwd: "/other-repo", baseDir: "docs" },
  );
  assert.deepEqual(crossRepo, {
    path: "/other-repo/docs/spec.md",
    external: true,
    startLine: 8,
    nonce: 5,
  });

  // 4. Same-repo Work item (`baseCwd` matches active workspaceCwd)
  const sameRepo = buildFocusedFileTarget(
    { rawPath: "./spec.md" },
    "/repo",
    6,
    { baseCwd: "/repo", baseDir: "docs" },
  );
  assert.deepEqual(sameRepo, {
    path: "docs/spec.md",
    nonce: 6,
  });
});

test("createMarkdownImageResolver resolves workspace raster, external images, sanitized SVGs, caches & rejects oversized/non-images", async () => {
  let wsReadCount = 0;
  let hostReadCount = 0;
  let lastWsOpts: unknown;
  let lastHostOpts: unknown;

  const mockBridge: Pick<
    RendererBridge,
    "readWorkspaceFileDetail" | "readWorkspaceFile" | "readHostFile"
  > = {
    async readWorkspaceFile() {
      return null;
    },
    async readWorkspaceFileDetail(
      _nodeId,
      filePath,
      _sessionId,
      opts,
    ): Promise<WorkspaceFileReadData | null> {
      wsReadCount += 1;
      lastWsOpts = opts;
      if (filePath === "docs/diagram.png") {
        return {
          path: filePath,
          text: null,
          binary: true,
          truncated: false,
          size: 68,
          mimeType: "image/png",
          imageBase64: SAMPLE_PNG_BASE64,
        };
      }
      if (filePath === "docs/icon.svg") {
        return {
          path: filePath,
          text: '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>evil()</script><rect width="10" height="10"/></svg>',
          binary: false,
          truncated: false,
          size: 120,
          mimeType: "image/svg+xml",
        };
      }
      if (filePath === "docs/huge.png") {
        return {
          path: filePath,
          text: null,
          binary: true,
          truncated: false,
          size: 12 * 1024 * 1024,
          mimeType: "image/png",
          oversized: true,
          maxImageBytes: 10 * 1024 * 1024,
        };
      }
      return null;
    },
    async readHostFile(_nodeId, filePath, opts): Promise<HostFileReadResult> {
      hostReadCount += 1;
      lastHostOpts = opts;
      if (filePath === "/external/photo.jpg") {
        return {
          ok: true,
          file: {
            path: filePath,
            parentDir: "/external",
            text: "",
            binary: true,
            truncated: false,
            size: 128,
            mimeType: "image/jpeg",
            imageBase64: SAMPLE_PNG_BASE64,
          },
        };
      }
      return { ok: false, error: "not found" };
    },
  };

  const resolve = createMarkdownImageResolver({
    bridge: mockBridge,
    nodeId: "local-private",
    workspaceCwd: "/repo",
    baseDir: "docs",
    sessionId: "sess-1",
    maxEntries: 2,
  });

  // Concurrent in-flight deduplication + workspace raster PNG
  const [png1, png2] = await Promise.all([
    resolve("./diagram.png"),
    resolve("./diagram.png"),
  ]);
  assert.equal(png1, `data:image/png;base64,${SAMPLE_PNG_BASE64}`);
  assert.equal(png2, png1);
  assert.equal(wsReadCount, 1);
  assert.deepEqual(lastWsOpts, {
    hostId: "local-private",
    cwd: "/repo",
    includeMedia: true,
  });

  // Subsequent call hits LRU cache
  const pngCached = await resolve("./diagram.png");
  assert.equal(pngCached, png1);
  assert.equal(wsReadCount, 1);

  // Sanitized SVG returned as safe base64 data URL with dangerous tags/attrs stripped
  const svgDataUrl = await resolve("./icon.svg");
  assert.ok(svgDataUrl?.startsWith("data:image/svg+xml;base64,"));
  const decodedSvg = Buffer.from(
    svgDataUrl!.slice("data:image/svg+xml;base64,".length),
    "base64",
  ).toString("utf8");
  assert.ok(decodedSvg.includes("<rect"));
  assert.ok(!decodedSvg.includes("<script"));
  assert.ok(!decodedSvg.includes("onload"));

  // External host JPEG
  const extJpg = await resolve("/external/photo.jpg");
  assert.equal(extJpg, `data:image/jpeg;base64,${SAMPLE_PNG_BASE64}`);
  assert.equal(hostReadCount, 1);
  assert.deepEqual(lastHostOpts, { cwd: "/repo", includeMedia: true });

  // maxEntries = 2 evicted `diagram.png` after `icon.svg` and `photo.jpg`
  await resolve("./diagram.png");
  assert.equal(wsReadCount, 3); // 1 (png) + 1 (svg) + 1 (re-read png after eviction)

  // Oversized, missing, and non-image paths return null
  assert.equal(await resolve("./huge.png"), null);
  assert.equal(await resolve("./missing.png"), null);
  assert.equal(await resolve("./README.md"), null);
});

test("ArtifactsPane headings render nested **`code`**, CJK bold, and LaTeX without raw ** markers", () => {
  const inlineHtml = renderToStaticMarkup(
    React.createElement(
      "h2",
      { className: "artifacts-heading" },
      renderHeadingInline(
        "核心函数 **`buildFocusedFileTarget`** 与 **中文粗体**（说明）及 $E=mc^2$",
      ),
    ),
  );
  assert.ok(
    inlineHtml.includes("<strong>") &&
      inlineHtml.includes("buildFocusedFileTarget") &&
      inlineHtml.includes("<code"),
    `expected strong + code in heading HTML: ${inlineHtml}`,
  );
  assert.ok(inlineHtml.includes("<strong>中文粗体</strong>"));
  assert.ok(inlineHtml.includes('class="katex"'));
  assert.ok(!inlineHtml.includes("**"), `raw ** leaked: ${inlineHtml}`);
  assert.ok(!inlineHtml.includes("<button"), "heading must not contain nested buttons");

  // Headings starting with list/quote/hr prefixes must render inline without block elements
  const numberedHeadingHtml = renderToStaticMarkup(
    React.createElement(
      "h2",
      { className: "artifacts-heading" },
      renderHeadingInline("1. **核心** `code` $x^2$"),
    ),
  );
  assert.equal(/<(?:ol|ul|li|blockquote|hr)\b/i.test(numberedHeadingHtml), false);
  assert.ok(numberedHeadingHtml.includes("<strong>核心</strong>"));
  assert.ok(numberedHeadingHtml.includes("<code"));
  assert.ok(numberedHeadingHtml.includes('class="katex"'));

  // Percent-encoded artifact image filenames (spaces & malformed % sequences) resolve safely
  const spacedImageArtifact: MetisSessionArtifact = {
    id: "art-img-space",
    sessionId: "sess-1",
    name: "diagram 1.png",
    relativePath: "docs/diagram 1.png",
    kind: "image",
    mimeType: "image/png",
    bytes: 128,
    updatedAtMs: 1_700_000_000_000,
    revision: "1",
    source: "agy-brain",
  };
  const imageMap = new Map<string, MetisSessionArtifact>([
    ["docs/diagram 1.png", spacedImageArtifact],
  ]);
  assert.equal(
    resolveArtifactImageMatch("./diagram%201.png", "docs", imageMap)?.id,
    "art-img-space",
  );
  assert.equal(
    resolveArtifactImageMatch("docs/diagram%201.png?v=2", null, imageMap)?.id,
    "art-img-space",
  );
  assert.equal(
    resolveArtifactImageMatch("100%_malformed.png", "docs", imageMap),
    null,
  );

  const artifact: MetisSessionArtifact = {
    id: "art-heading-test",
    sessionId: "sess-1",
    name: "guide.md",
    relativePath: "docs/guide.md",
    kind: "markdown",
    title: "设计说明",
    bytes: 512,
    updatedAtMs: 1_700_000_000_000,
    revision: "1",
    mimeType: "text/markdown",
    source: "agy-brain",
  };
  const initialContent: MetisSessionArtifactContent = {
    artifact,
    encoding: "utf8",
    content: [
      "# 总览",
      "",
      "## **`readWorkspaceFileDetail`** 与 **图片预览**（安全边界）",
      "",
      "正文段落。",
    ].join("\n"),
  };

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
  const paneHtml = renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      { value: { bridge: stubBridge as never, snapshot: null } },
      React.createElement(ArtifactsPane, {
        nodeId: "local-private",
        cwd: "/repo",
        sessionId: "sess-1",
        artifacts: [artifact],
        active: true,
        initialContent,
      }),
    ),
  );
  assert.ok(paneHtml.includes("readWorkspaceFileDetail"));
  assert.ok(paneHtml.includes("<strong>图片预览</strong>"));
  assert.ok(!paneHtml.includes("**"), `raw ** leaked into ArtifactsPane: ${paneHtml}`);
});

test("FilesView image extension detection and zero-dangerouslySetInnerHTML security invariant", () => {
  const store = createFilesCacheStore();
  assert.ok(store.fileMediaCache instanceof Map);
  const { isImageFilePath } = pathUtilsForIconCheck;
  assert.equal(isImageFilePath("logo.png"), true);
  assert.equal(isImageFilePath("photo.jpg"), true);
  assert.equal(isImageFilePath("banner.webp"), true);
  assert.equal(isImageFilePath("icon.svg"), true);
  assert.equal(isImageFilePath("anim.avif"), true);
  assert.equal(isImageFilePath("README.md"), false);
  assert.equal(isImageFilePath("App.tsx"), false);

  const filesViewSource = readFileSync(
    fileURLToPath(
      new URL("../renderer/components/FilesView.tsx", import.meta.url),
    ),
    "utf8",
  );
  assert.ok(
    !filesViewSource.includes("dangerouslySetInnerHTML"),
    "FilesView must never use dangerouslySetInnerHTML for SVG or file previews",
  );
  assert.ok(
    !/<(?:object|embed|iframe)\b/i.test(filesViewSource),
    "FilesView must never render SVG via <object>, <embed>, or <iframe>",
  );
});

test("FilesCacheStore invalidates both fileContentCache and fileMediaCache on workspace signal change", () => {
  const store = createFilesCacheStore();
  const scope = "local-private::/repo::sess-1";
  store.fileContentCache.set(`${scope}::README.md`, "# hello");
  store.fileMediaCache.set(`${scope}::logo.png`, {
    path: "logo.png",
    text: null,
    binary: true,
    truncated: false,
    size: 68,
    mimeType: "image/png",
    imageBase64: SAMPLE_PNG_BASE64,
  });
  store.fileMediaCache.set("other-scope::keep.png", {
    path: "keep.png",
    text: null,
    binary: true,
    truncated: false,
    size: 68,
    mimeType: "image/png",
    imageBase64: SAMPLE_PNG_BASE64,
  });

  // Initial baseline signal
  recordFilesWorkspaceSignal(
    store,
    scope,
    { diffRevision: 1, gitStatusFingerprint: "fp-1", turnSignal: "1:0" },
    true,
  );
  assert.equal(store.fileMediaCache.size, 2);

  // Changed revision invalidates only this scope's caches
  const changed = recordFilesWorkspaceSignal(
    store,
    scope,
    { diffRevision: 2, gitStatusFingerprint: "fp-1", turnSignal: "1:0" },
    true,
  );
  assert.equal(changed.changed, true);
  assert.equal(store.fileContentCache.has(`${scope}::README.md`), false);
  assert.equal(store.fileMediaCache.has(`${scope}::logo.png`), false);
  assert.equal(store.fileMediaCache.has("other-scope::keep.png"), true);
});

test("normalizeWorkspaceFiles and rankWorkspaceFileSuggestions support recursive nested paths for @ autocomplete", async () => {
  const rawRecursive = {
    path: "",
    truncated: true,
    entries: [
      {
        path: "apps/desktop/renderer/App.tsx",
        name: "App.tsx",
        type: "file",
      },
      {
        path: "docs/architecture.md",
        name: "architecture.md",
        type: "file",
      },
      {
        path: "packages/agent-server/src/workspace-files.ts",
        name: "workspace-files.ts",
        type: "file",
      },
    ],
  };

  // Preserve nested relative paths AND server rank order when preserveOrder=true
  const preserved = normalizeWorkspaceFilesResponse(rawRecursive, {
    preserveOrder: true,
  });
  assert.equal(preserved.truncated, true);
  assert.deepEqual(
    preserved.entries.map((e) => e.path),
    [
      "apps/desktop/renderer/App.tsx",
      "docs/architecture.md",
      "packages/agent-server/src/workspace-files.ts",
    ],
  );

  // Default normalization still keeps nested paths intact
  const normalized = normalizeWorkspaceFiles(rawRecursive);
  assert.ok(normalized.some((e) => e.path === "apps/desktop/renderer/App.tsx"));
  assert.ok(normalized.some((e) => e.path === "docs/architecture.md"));

  // Ranking prioritizes exact basename & prefix over substring/path matches
  const candidatePool = [
    "docs/app-guide.md",
    "apps/desktop/renderer/components/AppShell.tsx",
    "apps/desktop/renderer/App.tsx",
    "packages/core/src/wrapper.ts",
    "docs/architecture.md",
  ];
  const rankedExact = rankWorkspaceFileSuggestions(candidatePool, "App.tsx");
  assert.equal(rankedExact[0], "apps/desktop/renderer/App.tsx");

  const rankedPrefix = rankWorkspaceFileSuggestions(candidatePool, "App");
  assert.equal(rankedPrefix[0], "apps/desktop/renderer/App.tsx");
  assert.equal(rankedPrefix[1], "docs/app-guide.md");
  assert.equal(rankedPrefix[2], "apps/desktop/renderer/components/AppShell.tsx");

  const rankedPath = rankWorkspaceFileSuggestions(candidatePool, "docs/arch");
  assert.deepEqual(rankedPath, ["docs/architecture.md"]);

  // resolveUniqueWorkspaceFilePath resolves nested files once recursive index is populated
  assert.equal(
    resolveUniqueWorkspaceFilePath("App.tsx", candidatePool),
    "apps/desktop/renderer/App.tsx",
  );
  assert.equal(
    resolveUniqueWorkspaceFilePath("architecture.md", candidatePool),
    "docs/architecture.md",
  );

  // Mock bridge searchWorkspaceFiles indexes nested files across subdirectories
  const mockBridge = createMockBridge();
  const mockSearch = await mockBridge.searchWorkspaceFiles?.(
    "local-private",
    undefined,
    { filesOnly: true, limit: 200 },
  );
  assert.ok(mockSearch && mockSearch.entries.length > 0);
  assert.ok(
    mockSearch.entries.some((entry) => entry.path.includes("/")),
    `expected nested paths in mock searchWorkspaceFiles: ${JSON.stringify(mockSearch.entries.map((e) => e.path))}`,
  );
});

test("node-rpc-helpers forwards includeMedia and recursive/query/limit/filesOnly query parameters", async () => {
  const seenUrls: string[] = [];
  const fakeHandle = {
    async fetchJson(urlPath: string) {
      seenUrls.push(urlPath);
      if (urlPath.includes("/api/metis/workspace-files")) {
        return {
          path: "",
          entries: [
            {
              path: "apps/desktop/renderer/App.tsx",
              name: "App.tsx",
              type: "file",
            },
          ],
          truncated: true,
        };
      }
      if (urlPath.includes("/api/metis/workspace-file")) {
        return {
          path: "docs/diagram.png",
          text: null,
          binary: true,
          truncated: false,
          size: 68,
          mimeType: "image/png",
          imageBase64: SAMPLE_PNG_BASE64,
        };
      }
      return {
        path: "/tmp/huge.png",
        parentDir: "/tmp",
        text: null,
        binary: true,
        truncated: false,
        totalLines: 0,
        lines: 0,
        eof: true,
        size: 12 * 1024 * 1024,
        mimeType: "image/png",
        oversized: true,
        maxImageBytes: 10 * 1024 * 1024,
      };
    },
  };

  const listRes = (await fetchWorkspaceFilesViaHttp(
    fakeHandle as never,
    "/repo",
    "",
    { recursive: true, query: "App", limit: 2000, filesOnly: true },
  )) as { entries: Array<{ path: string }>; truncated?: boolean };
  assert.equal(listRes.truncated, true);
  assert.equal(listRes.entries[0]?.path, "apps/desktop/renderer/App.tsx");
  assert.ok(seenUrls[0]?.includes("recursive=1"));
  assert.ok(seenUrls[0]?.includes("query=App"));
  assert.ok(seenUrls[0]?.includes("limit=2000"));
  assert.ok(seenUrls[0]?.includes("filesOnly=1"));

  const wsFile = (await readWorkspaceFileViaHttp(
    fakeHandle as never,
    "/repo",
    "docs/diagram.png",
    { includeMedia: true },
  )) as { binary: boolean; mimeType?: string; imageBase64?: string };
  assert.ok(seenUrls[1]?.includes("includeMedia=1"));
  assert.equal(wsFile.binary, true);
  assert.equal(wsFile.mimeType, "image/png");
  assert.equal(wsFile.imageBase64, SAMPLE_PNG_BASE64);

  const hostFile = await readHostFileViaHttp(
    fakeHandle as never,
    "/tmp/huge.png",
    { includeMedia: true },
  );
  assert.ok(seenUrls[2]?.includes("includeMedia=1"));
  assert.equal(hostFile.oversized, true);
  assert.equal(hostFile.maxImageBytes, 10 * 1024 * 1024);
  assert.equal(hostFile.mimeType, "image/png");
});
