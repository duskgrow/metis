import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type {
  DesktopSnapshot,
  HostNode,
  PendingQuestion,
  RendererBridge,
  SessionItem,
  WorkRecordDto,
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
        try {
          const candidate = new URL(`${specifier}${ext}`, context.parentURL);
          if (existsSync(fileURLToPath(candidate))) {
            return {
              url: pathToFileURL(fileURLToPath(candidate)).href,
              shortCircuit: true,
            };
          }
        } catch {
          // Fall through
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
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { ThreadHeader } = await import(
  "../renderer/components/ThreadHeader.tsx"
);
const { WorkbenchRightDock, clampRightDockWidth } = await import(
  "../renderer/components/WorkbenchRightDock.tsx"
);
const { InspectorPane } = await import(
  "../renderer/components/InspectorPane.tsx"
);
const { FilesView } = await import("../renderer/components/FilesView.tsx");
const { BottomDock } = await import("../renderer/components/BottomDock.tsx");

function makeHost(overrides: Partial<HostNode> = {}): HostNode {
  return {
    id: "local",
    name: "nixos-desktop",
    isLocal: true,
    status: "online",
    lifecycle: "active",
    endpoint: "127.0.0.1:4190",
    projects: ["metis"],
    pendingCount: 0,
    runningCount: 0,
    ...overrides,
  };
}

function makeSession(
  id: string,
  overrides: Partial<SessionItem> = {},
): SessionItem {
  return {
    id,
    title: `Session ${id}`,
    hostId: "local",
    hostName: "nixos-desktop",
    isRemote: false,
    project: "metis",
    cwd: "/repo/metis",
    branch: "main",
    status: "idle",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    telemetry: {
      hostName: "nixos-desktop",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: "0",
    },
    ...overrides,
  };
}

function wrapProviders(
  node: React.ReactElement,
  snapshot: DesktopSnapshot,
): React.ReactElement {
  const stubBridge = {
    getSnapshot: async () => snapshot,
    subscribe: () => () => {},
    readHostFile: async () => ({ ok: false, error: "not-found" }),
    listHostFiles: async () => null,
  } as unknown as RendererBridge;
  return React.createElement(
    MetisBridgeContext.Provider,
    {
      value: {
        bridge: stubBridge,
        snapshot,
        theme: "dark",
        setTheme: () => {},
      },
    },
    React.createElement(KeyboardProvider, { isMac: false }, node),
  );
}

test("ThreadHeader is decluttered (no duplicate breadcrumb, overview Layers icon, or remote host chip) and degrades to ultra-compact on plain non-Git sessions", () => {
  const snap = buildInitialLiveSnapshot();
  snap.hosts = [makeHost({ id: "remote-1", name: "gpu-box", isLocal: false })];

  const work: WorkRecordDto = {
    id: "wrk_1",
    title: "UIUX Optimization",
    status: "active",
    projectKey: "metis",
    priorityScore: 10,
    revision: 1,
    summary: "",
    livingSpec: "",
    acceptance: [],
    createdAt: "2026-12-27T00:00:00.000Z",
    updatedAt: "2026-12-27T00:00:00.000Z",
  } as unknown as WorkRecordDto;

  // 1. Remote Git session with Diff + Artifacts + Fork + Unbound Work quick link
  const gitSession = makeSession("s-git", {
    hostId: "remote-1",
    hostName: "gpu-box",
    isRemote: true,
    branch: "feat/uiux",
    diffStat: "+42 -7",
    artifactCount: 2,
    hasUnreadArtifacts: true,
    forkedFromSessionId: "s-parent",
    forkedAtSeq: 12,
    additionalDirectories: ["/extra/docs"],
  });
  snap.sessions = [makeSession("s-parent"), gitSession];

  const gitHtml = renderToStaticMarkup(
    wrapProviders(
      React.createElement(ThreadHeader, {
        session: gitSession,
        hosts: snap.hosts,
        density: "standard",
        onChangeDensity: () => {},
        onOpenDiff: () => {},
        onOpenArtifacts: () => {},
        availableWorks: [work],
        onBindToWork: () => {},
        // Deprecated props accepted without rendering duplicate chrome
        onOpenBridge: () => {},
        onOpenWorkHome: () => {},
        onFocusProjectInGraph: () => {},
      }),
      snap,
    ),
  );

  // No duplicate 4-level breadcrumb or remote host chip
  assert.equal(gitHtml.includes('data-testid="thread-work-breadcrumb"'), false);
  assert.equal(gitHtml.includes('data-testid="thread-nav-breadcrumb"'), false);
  assert.equal(gitHtml.includes('data-testid="thread-work-bridge-btn"'), false);
  assert.equal(gitHtml.includes('data-testid="thread-remote-chip"'), false);
  assert.equal(gitHtml.includes("全局总览"), false);

  // Keeps paired Git repo/branch capsules + +N additionalDirs + Fork + 关联事项 + Diff + Docs
  assert.match(gitHtml, /data-testid="thread-workspace-pill"/);
  assert.match(gitHtml, /data-testid="thread-branch-pill"/);
  assert.match(gitHtml, /feat\/uiux/);
  assert.match(gitHtml, /data-testid="thread-extra-dirs-pill"/);
  assert.match(gitHtml, /\+1/);
  assert.match(gitHtml, /data-testid="thread-fork-lineage-btn"/);
  assert.match(gitHtml, /Fork #12/);
  assert.match(gitHtml, /data-testid="thread-work-bind-trigger"/);
  assert.match(gitHtml, /关联事项/);
  assert.match(gitHtml, /data-testid="thread-diff-pill"/);
  assert.match(gitHtml, /\+42/);
  assert.match(gitHtml, /-7/);
  assert.match(gitHtml, /data-testid="thread-artifact-pill"/);
  assert.match(gitHtml, /data-testid="thread-artifact-unread-dot"/);
  assert.equal(gitHtml.includes('data-compact="true"'), false);

  // 2. Plain non-Git independent session with no diff/artifacts/fork -> ultra-compact bar
  const plainSession = makeSession("s-plain", {
    branch: "",
    diffStat: "",
    artifactCount: 0,
  });
  const plainHtml = renderToStaticMarkup(
    wrapProviders(
      React.createElement(ThreadHeader, {
        session: plainSession,
        hosts: [makeHost()],
        density: "standard",
        onChangeDensity: () => {},
      }),
      snap,
    ),
  );
  assert.match(plainHtml, /data-compact="true"/);
  assert.match(plainHtml, /thread-header thread-header-surface is-compact/);
});

test("WorkbenchRightDock renders unified zero-jump header across Work & Inspector modes and embedded InspectorPane removes outer frame & redundant headers", () => {
  // Clamp width invariants: default 420, range [340, 720]
  assert.equal(clampRightDockWidth(200, 1440), 340);
  assert.equal(clampRightDockWidth(420, 1440), 420);
  assert.equal(clampRightDockWidth(999, 1440), 720);
  assert.equal(clampRightDockWidth(600, 960), 600);

  const snap = buildInitialLiveSnapshot();
  snap.hosts = [makeHost()];
  snap.sessions = [makeSession("s-1", { artifactCount: 2 })];

  const inspectorNode = React.createElement(InspectorPane, {
    visible: true,
    embeddedInRightDock: true,
    nodeId: "local",
    workspaceId: "metis",
    sessionId: "s-1",
    cwd: "/repo/metis",
    hostName: "nixos-desktop",
    activeTab: "diff",
    onChangeTab: () => {},
    inlineComments: [],
    onAddComment: () => {},
    onRemoveComment: () => {},
    onSendComments: () => {},
    fullWidth: false,
    onToggleFullWidth: () => {},
    onClose: () => {},
  });

  // 1. Bound Work session in `work` mode
  const workModeHtml = renderToStaticMarkup(
    wrapProviders(
      React.createElement(WorkbenchRightDock, {
        open: true,
        hasWork: true,
        workStatus: "active",
        activeMode: "work",
        onChangeMode: () => {},
        inspectorTab: "diff",
        onChangeInspectorTab: () => {},
        diffChangeCount: 3,
        fullWidth: false,
        onToggleFullWidth: () => {},
        onExpandWork: () => {},
        onClose: () => {},
        workContent: React.createElement("div", { "data-testid": "mock-work-drawer" }, "Work Body"),
        inspectorContent: inspectorNode,
      }),
      snap,
    ),
  );

  // 2. Bound Work session switched to `inspector` mode
  const inspectorModeHtml = renderToStaticMarkup(
    wrapProviders(
      React.createElement(WorkbenchRightDock, {
        open: true,
        hasWork: true,
        workStatus: "active",
        activeMode: "inspector",
        onChangeMode: () => {},
        inspectorTab: "diff",
        onChangeInspectorTab: () => {},
        diffChangeCount: 3,
        fullWidth: false,
        onToggleFullWidth: () => {},
        onExpandWork: () => {},
        onClose: () => {},
        workContent: React.createElement("div", { "data-testid": "mock-work-drawer" }, "Work Body"),
        inspectorContent: inspectorNode,
      }),
      snap,
    ),
  );

  // Both modes live in the exact same physical dock container with identical 2-icon actions
  for (const html of [workModeHtml, inspectorModeHtml]) {
    assert.match(html, /data-testid="workbench-right-dock"/);
    assert.match(html, /data-testid="right-dock-primary-segmented"/);
    assert.match(html, /data-testid="right-dock-tab-work"/);
    assert.match(html, /data-testid="right-dock-tab-inspector"/);
    assert.match(html, /data-testid="right-dock-fullwidth"/);
    assert.match(html, /data-testid="right-dock-close"/);
    // Embedded InspectorPane omits standalone resizer, duplicate wk-dock-tabs-bar, and host/project tag
    assert.equal(html.includes('class="inspector-resizer'), false);
    assert.equal(html.includes('data-testid="inspector-workspace-tag"'), false);
    assert.equal(html.includes('class="inspector-header"'), false);
  }
  // Embedded InspectorPane renders flattened 35px inline sub-bar (omits local same-workspace context tag)
  assert.match(inspectorModeHtml, /data-testid="inspector-embedded-subbar"/);
  assert.match(inspectorModeHtml, /data-embedded="true"/);
  assert.equal(
    inspectorModeHtml.includes('data-testid="inspector-embedded-context-tag"'),
    false,
  );

  // Remote host embedded InspectorPane surfaces muted remote context tag inside 35px sub-bar
  const remoteSnap = buildInitialLiveSnapshot();
  remoteSnap.hosts = [
    makeHost({ id: "remote-1", name: "gpu-box", isLocal: false }),
  ];
  remoteSnap.sessions = [
    makeSession("s-remote", { hostId: "remote-1", hostName: "gpu-box", isRemote: true }),
  ];
  const remoteEmbeddedHtml = renderToStaticMarkup(
    wrapProviders(
      React.createElement(InspectorPane, {
        visible: true,
        embeddedInRightDock: true,
        nodeId: "remote-1",
        workspaceId: "metis",
        sessionId: "s-remote",
        cwd: "/srv/metis",
        hostName: "gpu-box",
        activeTab: "diff",
        onChangeTab: () => {},
        inlineComments: [],
        onAddComment: () => {},
        onRemoveComment: () => {},
        onSendComments: () => {},
        fullWidth: false,
        onToggleFullWidth: () => {},
        onClose: () => {},
      }),
      remoteSnap,
    ),
  );
  assert.match(
    remoteEmbeddedHtml,
    /data-testid="inspector-embedded-context-tag"[^>]*>gpu-box\/metis</,
  );

  // Local cross-directory InspectorPane also surfaces muted directory context tag inside 35px sub-bar
  const crossDirEmbeddedHtml = renderToStaticMarkup(
    wrapProviders(
      React.createElement(InspectorPane, {
        visible: true,
        embeddedInRightDock: true,
        nodeId: "local",
        workspaceId: "other-repo",
        sessionId: "s-1",
        cwd: "/repo/other-repo",
        hostName: "nixos-desktop",
        activeTab: "diff",
        onChangeTab: () => {},
        inlineComments: [],
        onAddComment: () => {},
        onRemoveComment: () => {},
        onSendComments: () => {},
        fullWidth: false,
        onToggleFullWidth: () => {},
        onClose: () => {},
      }),
      snap,
    ),
  );
  assert.match(
    crossDirEmbeddedHtml,
    /data-testid="inspector-embedded-context-tag"[^>]*>other-repo</,
  );

  // 3. Unbound session renders [变更 | 文件 | 文档] directly in top 40px bar (no sub-bar when hidePrimaryTabs)
  const unboundHtml = renderToStaticMarkup(
    wrapProviders(
      React.createElement(WorkbenchRightDock, {
        open: true,
        hasWork: false,
        activeMode: "inspector",
        onChangeMode: () => {},
        inspectorTab: "diff",
        onChangeInspectorTab: () => {},
        visibleInspectorTabs: ["diff", "files", "artifacts"],
        artifactCount: 2,
        hasUnreadArtifacts: true,
        fullWidth: false,
        onToggleFullWidth: () => {},
        onClose: () => {},
        inspectorContent: React.cloneElement(inspectorNode, {
          hidePrimaryTabs: true,
        }),
      }),
      snap,
    ),
  );
  assert.match(unboundHtml, /data-testid="right-dock-inspector-segmented"/);
  assert.match(unboundHtml, /data-testid="inspector-tab-diff"/);
  assert.match(unboundHtml, /data-testid="inspector-tab-files"/);
  assert.match(unboundHtml, /data-testid="inspector-tab-artifacts"/);
  assert.equal(unboundHtml.includes('data-testid="inspector-embedded-subbar"'), false);

  // 3b. Narrow viewport full-width dock must NOT render blocking backdrop and preserves focus-region contract
  const prevWin = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    innerWidth: 960,
    localStorage: { getItem: () => null, setItem: () => {} },
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  let narrowOverlayHtml = "";
  let narrowFullWidthHtml = "";
  try {
    narrowOverlayHtml = renderToStaticMarkup(
      wrapProviders(
        React.createElement(WorkbenchRightDock, {
          open: true,
          hasWork: false,
          activeMode: "inspector",
          onChangeMode: () => {},
          inspectorTab: "files",
          onChangeInspectorTab: () => {},
          fullWidth: false,
          onToggleFullWidth: () => {},
          onClose: () => {},
          inspectorContent: React.cloneElement(inspectorNode, {
            hidePrimaryTabs: true,
          }),
        }),
        snap,
      ),
    );
    narrowFullWidthHtml = renderToStaticMarkup(
      wrapProviders(
        React.createElement(WorkbenchRightDock, {
          open: true,
          hasWork: false,
          activeMode: "inspector",
          onChangeMode: () => {},
          inspectorTab: "files",
          onChangeInspectorTab: () => {},
          fullWidth: true,
          onToggleFullWidth: () => {},
          onClose: () => {},
          inspectorContent: React.cloneElement(inspectorNode, {
            hidePrimaryTabs: true,
          }),
        }),
        snap,
      ),
    );
  } finally {
    (globalThis as { window?: unknown }).window = prevWin;
  }
  assert.match(narrowOverlayHtml, /data-testid="workbench-right-dock-backdrop"/);
  assert.equal(
    narrowFullWidthHtml.includes('data-testid="workbench-right-dock-backdrop"'),
    false,
  );
  assert.match(
    narrowFullWidthHtml,
    /class="workbench-right-dock is-full-width is-overlay"/,
  );
  assert.match(narrowFullWidthHtml, /data-focus-region="inspector"/);

  // 4. FilesView splits fixed flush .files-tree-header from scrollable .files-tree-scroll[role="tree"]
  //    and shows workspace directory name instead of redundant "工作区文件" copy
  const filesHtml = renderToStaticMarkup(
    wrapProviders(
      React.createElement(FilesView, {
        nodeId: "local",
        workspaceId: "metis",
        cwd: "/repo/metis",
        workspaceLabel: "metis",
        active: true,
      }),
      snap,
    ),
  );
  assert.match(
    filesHtml,
    /class="files-tree"[^>]*role="region"[^>]*data-focus-primary="true"/,
  );
  assert.equal(/class="files-tree"[^>]*role="tree"/.test(filesHtml), false);
  assert.match(filesHtml, /class="files-tree-header"/);
  assert.match(filesHtml, /class="files-tree-header-title mono">metis</);
  assert.equal(filesHtml.includes(">工作区文件<"), false);
  assert.match(
    filesHtml,
    /class="files-open-path-btn inspector-quiet-btn"[^>]*data-testid="files-open-path-trigger"/,
  );
  assert.match(filesHtml, /class="files-tree-scroll"/);

  // FilesView header title falls back to pathBaseName(cwd) when workspaceLabel is absent
  const cwdFallbackFilesHtml = renderToStaticMarkup(
    wrapProviders(
      React.createElement(FilesView, {
        nodeId: "local",
        workspaceId: "ws-2",
        cwd: "/srv/workspace/alpha-repo",
        active: true,
      }),
      snap,
    ),
  );
  assert.match(
    cwdFallbackFilesHtml,
    /class="files-tree-header-title mono">alpha-repo</,
  );

  // FilesView header title falls back to "当前目录" when neither label nor cwd is available
  const noCwdSnap = buildInitialLiveSnapshot();
  noCwdSnap.hosts = [makeHost()];
  noCwdSnap.sessions = [makeSession("s-no-cwd", { cwd: "" })];
  const defaultFallbackFilesHtml = renderToStaticMarkup(
    wrapProviders(
      React.createElement(FilesView, {
        nodeId: "local",
        workspaceId: "ws-3",
        sessionId: "s-no-cwd",
        active: true,
      }),
      noCwdSnap,
    ),
  );
  assert.match(
    defaultFallbackFilesHtml,
    /class="files-tree-header-title mono">当前目录</,
  );
});

test("Stream D components contain zero raw <select> or <input type=\"checkbox\"> elements and BottomDock uses MetisSelect for enum > 4 forms", () => {
  const componentsDir = fileURLToPath(
    new URL("../renderer/components/", import.meta.url),
  );
  const ownedFiles = [
    "ThreadHeader.tsx",
    "SessionSubagentStrip.tsx",
    "SubagentInstrumentBar.tsx",
    "WorkbenchRightDock.tsx",
    "InspectorPane.tsx",
    "DiffView.tsx",
    "BottomDock.tsx",
    "ToolCallCards.tsx",
  ];
  for (const file of ownedFiles) {
    const src = readFileSync(join(componentsDir, file), "utf8");
    assert.equal(
      /<select[\s>]/i.test(src),
      false,
      `${file} must not contain raw <select>`,
    );
    assert.equal(
      /type\s*=\s*["']checkbox["']/i.test(src),
      false,
      `${file} must not contain raw <input type="checkbox">`,
    );
  }

  // SSR BottomDock form mode with enum > 4 renders MetisSelect combobox (0 raw <select>)
  const snap = buildInitialLiveSnapshot();
  snap.hosts = [makeHost()];
  snap.sessions = [makeSession("s-form", { status: "question" })];
  const formQ: PendingQuestion = {
    id: "elicit-select-1",
    sessionId: "s-form",
    mode: "form",
    title: "Region Select",
    prompt: "Pick deployment region",
    options: [],
    schema: {
      type: "object",
      properties: {
        region: {
          type: "string",
          title: "Region",
          enum: ["us-east", "us-west", "eu-west", "ap-east", "ap-south"],
          enumNames: ["US East", "US West", "EU West", "AP East", "AP South"],
        },
      },
      required: ["region"],
    },
    source: "acp",
  };
  const formHtml = renderToStaticMarkup(
    wrapProviders(
      React.createElement(BottomDock, {
        approval: null,
        question: formQ,
        onResolveApproval: () => {},
        onAnswerQuestion: () => {},
      }),
      snap,
    ),
  );
  assert.equal(/<select[\s>]/i.test(formHtml), false);
  assert.match(formHtml, /role="combobox"/);
  assert.match(formHtml, /data-testid="elicitation-select-region"/);
});
