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
import type {
  DesktopSnapshot,
  HostNode,
  MessageItem,
  RendererBridge,
  SessionItem,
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
  buildArtifactComposerAttachment,
  buildSafeImageDataUrl,
  findArtifactByQuery,
  formatArtifactBytes,
} = await import("../renderer/components/artifacts-utils.ts");
const { ArtifactsPane } = await import(
  "../renderer/components/ArtifactsPane.tsx"
);
const {
  InspectorPane,
  resolveVisibleInspectorTabs,
  stepInspectorTab,
} = await import("../renderer/components/InspectorPane.tsx");
const { ThreadHeader } = await import(
  "../renderer/components/ThreadHeader.tsx"
);
const { AssistantArtifactsBar } = await import(
  "../renderer/components/ConversationPane.tsx"
);
const {
  FALLBACK_METIS_PLATFORM_COMMANDS,
  prepareSlashCommandSubmission,
  resolvePlatformCommandName,
} = await import("../renderer/bridge/slash-commands.ts");
const { createDesktopCommands } = await import(
  "../renderer/useDesktopCommands.ts"
);
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { cloneDesktopSnapshotShallow } = await import(
  "../renderer/bridge/snapshot-clone.ts"
);
const { buildSessionHistoryCacheEntry } = await import(
  "../renderer/bridge/session-history-cache.ts"
);

function makeHost(
  id = "local",
  name = "local-mac",
  overrides: Partial<HostNode> = {},
): HostNode {
  return {
    id,
    name,
    isLocal: id === "local",
    status: "online",
    lifecycle: "active",
    endpoint: "127.0.0.1:4190",
    projects: ["metis"],
    pendingCount: 0,
    runningCount: 0,
    ...overrides,
  };
}

function makeArtifact(
  overrides: Partial<MetisSessionArtifact> = {},
): MetisSessionArtifact {
  return {
    id: "art-plan",
    sessionId: "acp-agy-m7",
    name: "implementation_plan.md",
    relativePath: "implementation_plan.md",
    kind: "markdown",
    title: "Implementation Plan",
    bytes: 1536,
    updatedAtMs: 1_700_000_010_000,
    revision: "1",
    mimeType: "text/markdown",
    source: "agy-brain",
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionItem> = {}): SessionItem {
  return {
    id: "acp-agy-m7",
    title: "M7 会话产物测试",
    hostId: "local",
    hostName: "local-mac",
    isRemote: false,
    project: "metis",
    cwd: "/work/metis",
    branch: "main",
    status: "idle",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    provider: "acp:agy",
    model: "claude-sonnet",
    engineLabel: "Antigravity",
    permissionPreset: "auto-edit",
    diffStats: { files: 1, added: 10, deleted: 2 },
    telemetry: { contextUsedTokens: 1000, contextWindowTokens: 200000 },
    ...overrides,
  };
}

function makeStubBridge(
  snapshot: DesktopSnapshot,
  overrides: Partial<RendererBridge> = {},
): RendererBridge {
  const base = {
    mode: "electron",
    getSnapshot: async () => snapshot,
    subscribe: () => () => {},
    markArtifactsRead: () => {},
    listSessionArtifacts: async () => [],
    readSessionArtifact: async () => null,
    getWorkspaceFiles: async () => [],
    getWorkspaceDiff: async () => ({
      scope: "working-tree",
      isGitRepo: true,
      total: 0,
      added: 0,
      deleted: 0,
      files: [],
    }),
    ...overrides,
  };
  return base as unknown as RendererBridge;
}

function renderWithProviders(
  node: React.ReactElement,
  snapshot: DesktopSnapshot,
  bridgeOverrides: Partial<RendererBridge> = {},
): string {
  const bridge = makeStubBridge(snapshot, bridgeOverrides);
  return renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      { value: { bridge, snapshot } },
      React.createElement(KeyboardProvider, null, node),
    ),
  );
}

test("artifacts-utils: findArtifactByQuery, buildSafeImageDataUrl MIME whitelist, formatArtifactBytes, and composer attachment path hygiene", () => {
  const plan = makeArtifact({
    id: "art-plan",
    name: "implementation_plan.md",
    relativePath: "docs/implementation_plan.md",
    title: "M7 Plan",
    updatedAtMs: 1_700_000_010_000,
  });
  const walk = makeArtifact({
    id: "art-walk",
    name: "walkthrough.md",
    relativePath: "walkthrough.md",
    title: "Verification Walkthrough",
    updatedAtMs: 1_700_000_020_000,
  });
  const arch = makeArtifact({
    id: "art-arch",
    name: "architecture.svg",
    relativePath: "diagrams/architecture.svg",
    kind: "image",
    title: "System Architecture",
    mimeType: "image/svg+xml",
    updatedAtMs: 1_700_000_015_000,
  });
  const list = [plan, walk, arch];

  // Empty query returns latest updated artifact
  assert.equal(findArtifactByQuery(list, "")?.id, "art-walk");
  assert.equal(findArtifactByQuery(list, "   ")?.id, "art-walk");
  assert.equal(findArtifactByQuery([], "plan"), null);

  // Exact id / name / title
  assert.equal(findArtifactByQuery(list, "art-plan")?.id, "art-plan");
  assert.equal(findArtifactByQuery(list, "architecture.svg")?.id, "art-arch");
  assert.equal(findArtifactByQuery(list, "M7 Plan")?.id, "art-plan");

  // Case-insensitive prefix & substring
  assert.equal(findArtifactByQuery(list, "impl")?.id, "art-plan");
  assert.equal(findArtifactByQuery(list, "walk")?.id, "art-walk");
  assert.equal(findArtifactByQuery(list, "Architecture")?.id, "art-arch");
  assert.equal(findArtifactByQuery(list, "nonexistent"), null);

  // Safe image data URL whitelist
  const validB64 = Buffer.from("<svg><script>alert(1)</script></svg>").toString(
    "base64",
  );
  assert.equal(
    buildSafeImageDataUrl("image/png", "iVBORw0KGgo="),
    "data:image/png;base64,iVBORw0KGgo=",
  );
  assert.equal(
    buildSafeImageDataUrl("image/jpeg", "/9j/4AAQ"),
    "data:image/jpeg;base64,/9j/4AAQ",
  );
  assert.equal(
    buildSafeImageDataUrl("image/webp", "UklGRg=="),
    "data:image/webp;base64,UklGRg==",
  );
  assert.equal(
    buildSafeImageDataUrl("image/gif", "R0lGODlh"),
    "data:image/gif;base64,R0lGODlh",
  );
  assert.equal(
    buildSafeImageDataUrl("IMAGE/SVG+XML; charset=utf-8", validB64),
    `data:image/svg+xml;base64,${validB64}`,
  );

  // Rejects unsafe / non-whitelisted MIME types and invalid base64
  assert.equal(buildSafeImageDataUrl("text/html", validB64), null);
  assert.equal(buildSafeImageDataUrl("application/javascript", validB64), null);
  assert.equal(buildSafeImageDataUrl("image/bmp", validB64), null);
  assert.equal(buildSafeImageDataUrl(undefined, validB64), null);
  assert.equal(buildSafeImageDataUrl("image/png", "not valid base64!!"), null);
  assert.equal(buildSafeImageDataUrl("image/png", "===="), null);
  assert.equal(buildSafeImageDataUrl("image/png", "abc=def="), null);
  assert.equal(buildSafeImageDataUrl("image/png", "abc"), null);
  assert.equal(buildSafeImageDataUrl("image/png", "   "), null);

  // formatArtifactBytes
  assert.equal(formatArtifactBytes(0), "0 B");
  assert.equal(formatArtifactBytes(512), "512 B");
  assert.equal(formatArtifactBytes(1536), "1.5 KB");
  assert.equal(formatArtifactBytes(15 * 1024), "15.0 KB");
  assert.equal(formatArtifactBytes(2.5 * 1024 * 1024), "2.5 MB");

  // Composer attachment never includes host absolute paths
  const att = buildArtifactComposerAttachment(plan);
  assert.equal(att.filePath, "docs/implementation_plan.md");
  assert.equal(att.label, "M7 Plan");
  assert.ok(!att.filePath?.startsWith("/"));
  assert.ok(!(att.detail ?? "").includes("/home/"));
  assert.ok(!(att.detail ?? "").includes("/work/"));
  assert.match(att.detail ?? "", /docs\/implementation_plan\.md/);
});

test("InspectorPane hides 3rd 文档 tab and skips it in keyboard stepping when 0 artifacts, and shows it when >0 artifacts", () => {
  const hiddenTabs = resolveVisibleInspectorTabs(0, "diff");
  assert.deepEqual(hiddenTabs, ["diff", "files"]);
  assert.equal(stepInspectorTab("diff", "next", hiddenTabs), "files");
  assert.equal(stepInspectorTab("files", "next", hiddenTabs), "diff");
  assert.equal(stepInspectorTab("diff", "prev", hiddenTabs), "files");

  const visibleTabs = resolveVisibleInspectorTabs(2, "diff");
  assert.deepEqual(visibleTabs, ["diff", "files", "artifacts"]);
  assert.equal(stepInspectorTab("diff", "next", visibleTabs), "files");
  assert.equal(stepInspectorTab("files", "next", visibleTabs), "artifacts");
  assert.equal(stepInspectorTab("artifacts", "next", visibleTabs), "diff");
  assert.equal(stepInspectorTab("diff", "prev", visibleTabs), "artifacts");

  const snapshot = buildInitialLiveSnapshot();
  snapshot.hosts = [makeHost()];
  snapshot.sessions = [makeSession()];

  const htmlZero = renderWithProviders(
    React.createElement(InspectorPane, {
      visible: true,
      nodeId: "local",
      workspaceId: "metis",
      sessionId: "acp-agy-m7",
      cwd: "/work/metis",
      hostName: "local-mac",
      activeTab: "diff",
      onChangeTab: () => {},
      artifacts: [],
      inlineComments: [],
      onAddComment: () => {},
      onRemoveComment: () => {},
      onSendComments: () => {},
      fullWidth: false,
      onToggleFullWidth: () => {},
      onClose: () => {},
    }),
    snapshot,
  );
  assert.ok(!htmlZero.includes('data-testid="inspector-tab-artifacts"'));

  const htmlWithArtifacts = renderWithProviders(
    React.createElement(InspectorPane, {
      visible: true,
      nodeId: "local",
      workspaceId: "metis",
      sessionId: "acp-agy-m7",
      cwd: "/work/metis",
      hostName: "local-mac",
      activeTab: "diff",
      onChangeTab: () => {},
      artifacts: [makeArtifact(), makeArtifact({ id: "art-2", name: "b.md" })],
      hasUnreadArtifacts: true,
      inlineComments: [],
      onAddComment: () => {},
      onRemoveComment: () => {},
      onSendComments: () => {},
      fullWidth: false,
      onToggleFullWidth: () => {},
      onClose: () => {},
    }),
    snapshot,
  );
  assert.ok(htmlWithArtifacts.includes('data-testid="inspector-tab-artifacts"'));
  assert.ok(htmlWithArtifacts.includes("文档"));
  assert.ok(htmlWithArtifacts.includes(">2<"));
  assert.ok(
    htmlWithArtifacts.includes('data-testid="inspector-tab-artifacts-unread"'),
  );
});

test("ArtifactsPane renders markdown, text, SVG strictly via <img data:...>, and handles empty, offline, error, and narrow/wide layouts honestly", () => {
  const snapshot = buildInitialLiveSnapshot();
  snapshot.hosts = [makeHost()];
  snapshot.sessions = [makeSession()];

  const mdArt = makeArtifact({
    id: "art-md",
    name: "plan.md",
    relativePath: "plan.md",
    kind: "markdown",
    title: "设计方案",
  });
  const mdContent: MetisSessionArtifactContent = {
    artifact: mdArt,
    encoding: "utf8",
    content: "# 方案标题\n\n**关键结论**",
    truncated: false,
  };

  // 1. Markdown in wide layout
  const mdHtml = renderWithProviders(
    React.createElement(ArtifactsPane, {
      sessionId: "acp-agy-m7",
      artifacts: [mdArt],
      wide: true,
      active: true,
      initialContent: mdContent,
    }),
    snapshot,
  );
  assert.ok(mdHtml.includes('data-testid="artifacts-list"'));
  assert.ok(mdHtml.includes('data-testid="artifacts-markdown-view"'));
  assert.ok(mdHtml.includes("方案标题"));
  assert.ok(mdHtml.includes("<strong>关键结论</strong>"));

  // 2. Plain text in narrow layout (<select> + <pre>)
  const txtArt = makeArtifact({
    id: "art-txt",
    name: "notes.txt",
    relativePath: "notes.txt",
    kind: "text",
    title: "Raw Log",
    mimeType: "text/plain",
  });
  const txtHtml = renderWithProviders(
    React.createElement(ArtifactsPane, {
      sessionId: "acp-agy-m7",
      artifacts: [txtArt],
      wide: false,
      active: true,
      initialContent: {
        artifact: txtArt,
        encoding: "utf8",
        content: "line 1\nline 2",
        truncated: false,
      },
    }),
    snapshot,
  );
  assert.ok(txtHtml.includes('data-testid="artifacts-select"'));
  assert.ok(txtHtml.includes('data-testid="artifacts-text-view"'));
  assert.ok(txtHtml.includes("line 1\nline 2"));

  // 3. SVG image security invariant: strictly <img src="data:image/svg+xml;base64,..." />, NEVER raw inline <svg>/<script>
  const svgArt = makeArtifact({
    id: "art-svg",
    name: "diagram.svg",
    relativePath: "diagram.svg",
    kind: "image",
    title: "架构图",
    mimeType: "image/svg+xml",
  });
  const rawSvg =
    '<svg xmlns="http://www.w3.org/2000/svg"><script>window.__xss=1</script><rect width="10" height="10"/></svg>';
  const svgBase64 = Buffer.from(rawSvg, "utf8").toString("base64");
  const svgHtml = renderWithProviders(
    React.createElement(ArtifactsPane, {
      sessionId: "acp-agy-m7",
      artifacts: [svgArt],
      wide: true,
      active: true,
      initialContent: {
        artifact: svgArt,
        encoding: "base64",
        content: svgBase64,
        truncated: false,
      },
    }),
    snapshot,
  );
  assert.ok(svgHtml.includes('data-testid="artifacts-image-view"'));
  assert.ok(
    svgHtml.includes(`src="data:image/svg+xml;base64,${svgBase64}"`),
  );
  assert.ok(svgHtml.includes("<img "));
  assert.ok(!svgHtml.includes("window.__xss"));
  assert.ok(!svgHtml.includes("<script>"));

  // 4. Unsafe image MIME is blocked cleanly
  const badImgArt = makeArtifact({
    id: "art-bad",
    name: "evil.html",
    relativePath: "evil.html",
    kind: "image",
    mimeType: "text/html",
  });
  const badImgHtml = renderWithProviders(
    React.createElement(ArtifactsPane, {
      sessionId: "acp-agy-m7",
      artifacts: [badImgArt],
      wide: true,
      active: true,
      initialContent: {
        artifact: badImgArt,
        encoding: "base64",
        content: svgBase64,
        truncated: false,
      },
    }),
    snapshot,
  );
  assert.ok(badImgHtml.includes('data-testid="artifacts-unsafe-image-state"'));
  assert.ok(!badImgHtml.includes("<img "));

  // 5. Empty state
  const emptyHtml = renderWithProviders(
    React.createElement(ArtifactsPane, {
      sessionId: "acp-agy-m7",
      artifacts: [],
      wide: true,
      active: true,
    }),
    snapshot,
  );
  assert.ok(emptyHtml.includes('data-testid="artifacts-empty-state"'));
  assert.ok(emptyHtml.includes("当前会话暂无产物文档"));

  // 6. Offline state with cached content shows quiet offline bar + disabled refresh button
  const offlineCachedHtml = renderWithProviders(
    React.createElement(ArtifactsPane, {
      sessionId: "acp-agy-m7",
      artifacts: [mdArt],
      wide: true,
      active: true,
      hostOffline: true,
      initialContent: mdContent,
    }),
    snapshot,
  );
  assert.ok(offlineCachedHtml.includes('data-testid="artifacts-offline-banner"'));
  assert.ok(offlineCachedHtml.includes('data-testid="artifacts-markdown-view"'));
  assert.match(
    offlineCachedHtml,
    /disabled=""[^>]*data-testid="artifact-action-refresh"|data-testid="artifact-action-refresh"[^>]*disabled=""/,
  );

  // 7. Offline state without cached content shows honest offline notice
  const offlineEmptyHtml = renderWithProviders(
    React.createElement(ArtifactsPane, {
      sessionId: "acp-agy-m7",
      artifacts: [mdArt],
      wide: true,
      active: true,
      hostOffline: true,
    }),
    snapshot,
  );
  assert.ok(
    offlineEmptyHtml.includes('data-testid="artifacts-offline-state"'),
  );

  // 8. Error state (e.g. 413 oversized) shows message + Retry button
  const errorHtml = renderWithProviders(
    React.createElement(ArtifactsPane, {
      sessionId: "acp-agy-m7",
      artifacts: [mdArt],
      wide: true,
      active: true,
      initialError: "产物文件过大，超出预览上限",
    }),
    snapshot,
  );
  assert.ok(errorHtml.includes('data-testid="artifacts-error-state"'));
  assert.ok(errorHtml.includes("产物文件过大，超出预览上限"));
  assert.ok(errorHtml.includes('data-testid="artifacts-retry-btn"'));
});

test("ThreadHeader renders [文档 N] pill and unread dot only when artifacts exist", () => {
  const snapshot = buildInitialLiveSnapshot();
  const host = makeHost();
  snapshot.hosts = [host];

  const baseProps = {
    hosts: [host],
    sidebarOpen: true,
    density: "comfortable" as const,
    onChangeDensity: () => {},
    onRenameSession: () => {},
    onArchiveToggle: () => {},
    onOpenDiff: () => {},
    onOpenArtifacts: () => {},
  };

  // 0 artifacts -> zero pill
  const s0 = makeSession({ artifacts: [], artifactCount: 0 });
  snapshot.sessions = [s0];
  const html0 = renderWithProviders(
    React.createElement(ThreadHeader, { ...baseProps, session: s0 }),
    snapshot,
  );
  assert.ok(!html0.includes('data-testid="thread-artifact-pill"'));

  // 2 artifacts + unread -> pill with count 2 + unread dot
  const s2Unread = makeSession({
    artifacts: [makeArtifact(), makeArtifact({ id: "art-2", name: "b.md" })],
    artifactCount: 2,
    hasUnreadArtifacts: true,
  });
  snapshot.sessions = [s2Unread];
  const html2Unread = renderWithProviders(
    React.createElement(ThreadHeader, { ...baseProps, session: s2Unread }),
    snapshot,
  );
  assert.ok(html2Unread.includes('data-testid="thread-artifact-pill"'));
  assert.ok(html2Unread.includes("文档"));
  assert.ok(html2Unread.includes(">2<"));
  assert.ok(html2Unread.includes('data-testid="thread-artifact-unread-dot"'));

  // 2 artifacts + read -> pill without unread dot
  const s2Read = makeSession({
    artifacts: [makeArtifact(), makeArtifact({ id: "art-2", name: "b.md" })],
    artifactCount: 2,
    hasUnreadArtifacts: false,
  });
  snapshot.sessions = [s2Read];
  const html2Read = renderWithProviders(
    React.createElement(ThreadHeader, { ...baseProps, session: s2Read }),
    snapshot,
  );
  assert.ok(html2Read.includes('data-testid="thread-artifact-pill"'));
  assert.ok(!html2Read.includes('data-testid="thread-artifact-unread-dot"'));
});

test("Scheme B AssistantArtifactsBar renders up to 3 compact pills + overflow pill and nothing for empty list", () => {
  const emptyHtml = renderToStaticMarkup(
    React.createElement(AssistantArtifactsBar, {
      sessionId: "acp-agy-m7",
      artifacts: [],
    }),
  );
  assert.equal(emptyHtml, "");

  const fiveArtifacts = [1, 2, 3, 4, 5].map((n) =>
    makeArtifact({
      id: `art-${n}`,
      name: `doc-${n}.md`,
      relativePath: `doc-${n}.md`,
      title: `文档 ${n}`,
    }),
  );
  const barHtml = renderToStaticMarkup(
    React.createElement(AssistantArtifactsBar, {
      sessionId: "acp-agy-m7",
      artifacts: fiveArtifacts,
    }),
  );
  assert.ok(barHtml.includes('data-testid="assistant-artifacts-bar"'));
  const pillCount = (barHtml.match(/data-testid="assistant-artifact-pill"/g) ?? []).length;
  assert.equal(pillCount, 3);
  assert.ok(barHtml.includes("文档 1"));
  assert.ok(barHtml.includes("文档 3"));
  assert.ok(!barHtml.includes("文档 4"));
  assert.ok(barHtml.includes('data-testid="assistant-artifact-overflow"'));
  assert.ok(barHtml.includes("+2"));
});

test("/artifact platform command parity and conditional g r chord registration", () => {
  const cmd = FALLBACK_METIS_PLATFORM_COMMANDS.find((c) => c.name === "artifact");
  assert.ok(cmd);
  assert.equal(cmd?.executionKind, "action");
  assert.equal(resolvePlatformCommandName("artifact"), "artifact");
  assert.equal(resolvePlatformCommandName("文档"), "artifact");
  assert.equal(resolvePlatformCommandName("产物"), "artifact");
  assert.equal(resolvePlatformCommandName("artifacts"), "artifact");

  const prepBlocked = prepareSlashCommandSubmission(
    {
      rawName: "artifact",
      name: "artifact",
      args: "plan",
      line: "/artifact plan",
    },
    cmd,
    [
      {
        id: "att-1",
        kind: "file",
        label: "README.md",
        promptText: "README.md",
      },
    ],
  );
  assert.equal(prepBlocked.ok, false);

  // Conditional g r chord registration
  const snapshot = buildInitialLiveSnapshot();
  snapshot.hosts = [makeHost()];
  const sessionWithArt = makeSession({
    artifacts: [makeArtifact()],
    artifactCount: 1,
    hasUnreadArtifacts: true,
  });
  snapshot.sessions = [sessionWithArt];

  let openedDiffPanel = false;
  let activeTab: "diff" | "files" | "artifacts" = "diff";
  const markedReadIds: string[] = [];

  const focusedRegions: string[] = [];
  const bindingsRef = {
    current: {
      bridge: makeStubBridge(snapshot, {
        markArtifactsRead: (id: string) => {
          markedReadIds.push(id);
        },
      }),
      snapshot,
      activeSession: sessionWithArt,
      activeNodeId: "local",
      activeWorkspaceId: "metis",
      primaryTab: "workbench" as const,
      sidebarOpen: true,
      diffPanelOpen: false,
      inspectorTab: "diff" as const,
      terminalOpen: false,
      composerTextareaRef: { current: null },
      setPrimaryTab: () => {},
      setSidebarOpen: () => {},
      setDiffPanelOpen: (next: boolean | ((v: boolean) => boolean)) => {
        openedDiffPanel = typeof next === "function" ? next(openedDiffPanel) : next;
      },
      setInspectorTab: (tab: "diff" | "files" | "artifacts") => {
        activeTab = tab;
      },
      setInspectorFullWidth: () => {},
      setTerminalOpen: () => {},
      toggleCommandPalette: () => {},
      openSettings: () => {},
      toggleSettings: () => {},
      toggleShortcutSheet: () => {},
      focusNextAttention: () => {},
      kb: {
        activeRegion: "stream",
        focusRegion: (region: string) => {
          focusedRegions.push(region);
        },
      },
    },
  };

  // Hidden when hasActiveArtifacts: false
  const cmdsWithout = createDesktopCommands(bindingsRef as never, {
    hasActiveSession: true,
    hasActiveArtifacts: false,
  });
  assert.equal(
    cmdsWithout.some((c) => c.id === "chord.artifacts"),
    false,
  );

  // Registered when hasActiveArtifacts: true
  const cmdsWith = createDesktopCommands(bindingsRef as never, {
    hasActiveSession: true,
    hasActiveArtifacts: true,
  });
  const artCmd = cmdsWith.find((c) => c.id === "chord.artifacts");
  assert.ok(artCmd);
  assert.deepEqual(artCmd?.defaultBindings, ["g r"]);
  assert.equal(
    artCmd?.when?.({
      activeRegion: "stream",
      hasOverlay: false,
      isMac: false,
      inEditable: false,
      inTerminal: false,
    }),
    true,
  );
  assert.equal(
    artCmd?.when?.({
      activeRegion: "stream",
      hasOverlay: true,
      isMac: false,
      inEditable: false,
      inTerminal: false,
    }),
    false,
  );

  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    cb(0);
    return 0;
  }) as typeof requestAnimationFrame;
  try {
    artCmd?.run({
      activeRegion: "stream",
      hasOverlay: false,
      isMac: false,
      inEditable: false,
      inTerminal: false,
    });
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
  }
  assert.equal(openedDiffPanel, true);
  assert.equal(activeTab, "artifacts");
  assert.deepEqual(markedReadIds, ["acp-agy-m7"]);
  assert.deepEqual(focusedRegions, ["inspector"]);
});

test("snapshot-clone deep-clones session.artifacts and msg.artifacts and invalidates cache on revision updates", () => {
  const snapshot = buildInitialLiveSnapshot();
  snapshot.hosts = [makeHost()];
  const artV1 = makeArtifact({ revision: "1" });
  const msgArtV1 = makeArtifact({ id: "art-inline", revision: "1" });
  const msg: MessageItem = {
    id: "m-1",
    role: "assistant",
    content: "生成了产物文档",
    timestamp: "10:00",
    artifacts: [msgArtV1],
  };
  const session = makeSession({
    artifacts: [artV1],
    artifactCount: 1,
    hasUnreadArtifacts: true,
  });
  snapshot.sessions = [session];
  snapshot.messagesBySession[session.id] = [msg];

  const clone1 = cloneDesktopSnapshotShallow(snapshot);
  assert.notEqual(clone1.sessions[0]?.artifacts, snapshot.sessions[0]?.artifacts);
  assert.notEqual(
    clone1.sessions[0]?.artifacts?.[0],
    snapshot.sessions[0]?.artifacts?.[0],
  );
  assert.notEqual(
    clone1.messagesBySession[session.id]?.[0]?.artifacts,
    snapshot.messagesBySession[session.id]?.[0]?.artifacts,
  );
  assert.notEqual(
    clone1.messagesBySession[session.id]?.[0]?.artifacts?.[0],
    snapshot.messagesBySession[session.id]?.[0]?.artifacts?.[0],
  );

  // Mutating original does not affect clone1; updating revision produces fresh clone2
  const updatedMsgArt = makeArtifact({ id: "art-inline", revision: "2" });
  snapshot.messagesBySession[session.id] = [
    { ...msg, artifacts: [updatedMsgArt] },
  ];
  const clone2 = cloneDesktopSnapshotShallow(snapshot);
  assert.equal(
    clone1.messagesBySession[session.id]?.[0]?.artifacts?.[0]?.revision,
    "1",
  );
  assert.equal(
    clone2.messagesBySession[session.id]?.[0]?.artifacts?.[0]?.revision,
    "2",
  );
});

test("session-history-cache preserves msg.artifacts and ArtifactsPane isolates cross-session content with matching relativePath", () => {
  const art = makeArtifact({
    id: "implementation_plan.md",
    sessionId: "acp-agy-s1",
    relativePath: "implementation_plan.md",
    revision: "100:50",
  });
  const committedMsg: MessageItem = {
    id: "m-committed",
    role: "assistant",
    content: "方案已完成",
    timestamp: "10:05",
    seq: 4,
    artifacts: [art],
  };
  const cacheEntry = buildSessionHistoryCacheEntry({
    hostId: "local",
    sessionId: "acp-agy-s1",
    protocol: "acp",
    messages: [committedMsg],
    lastSeq: 4,
    cachedAtMs: 1_700_000_050_000,
  });
  assert.equal(cacheEntry.messages.length, 1);
  assert.equal(cacheEntry.messages[0]?.artifacts?.length, 1);
  assert.equal(cacheEntry.messages[0]?.artifacts?.[0]?.id, "implementation_plan.md");
  assert.notEqual(cacheEntry.messages[0]?.artifacts, committedMsg.artifacts);

  // Cross-session isolation: content from s1 must not render when ArtifactsPane is viewing s2
  const snapshot = buildInitialLiveSnapshot();
  snapshot.hosts = [makeHost()];
  const s2Art = makeArtifact({
    id: "implementation_plan.md",
    sessionId: "acp-agy-s2",
    relativePath: "implementation_plan.md",
  });
  const s1Content: MetisSessionArtifactContent = {
    artifact: art,
    encoding: "utf8",
    content: "SECRET_FROM_SESSION_1",
  };
  const html = renderWithProviders(
    React.createElement(ArtifactsPane, {
      sessionId: "acp-agy-s2",
      artifacts: [s2Art],
      wide: true,
      active: true,
      hostOffline: true,
      initialContent: s1Content,
    }),
    snapshot,
  );
  assert.ok(!html.includes("SECRET_FROM_SESSION_1"));
  assert.ok(html.includes('data-artifacts-state="offline"'));
});
