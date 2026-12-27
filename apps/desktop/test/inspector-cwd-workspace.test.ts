import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React, { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type {
  DesktopSnapshot,
  HostNode,
  InlineDiffComment,
  RendererBridge,
  SessionItem,
  WorkDetailResponse,
  WorkspaceFileNode,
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
    if (url.endsWith(".tsx") && url.includes("/renderer/")) {
      const filePath = fileURLToPath(url);
      const source = readFileSync(filePath, "utf8");
      const transpiled = ts.transpileModule(source, {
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
        source: transpiled.outputText,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const {
  buildDiffQueryOpts,
  formatInlineDiffCommentsMarkdown,
  resolveDiffWorkspaceContext,
  stepDiffFilePath,
} = await import("../renderer/components/DiffView.tsx");
const {
  buildFilesRequestOpts,
  buildFilesWorkspaceScopeKey,
  flattenVisibleFileTree,
  resolveFileTreeKeyAction,
  resolveFilesWorkspaceContext,
} = await import("../renderer/components/FilesView.tsx");
const {
  getWorkspaceDisplayLabel,
  InspectorPane,
  resolveInspectorWorkspaceContext,
  resolveVisibleInspectorTabs,
  stepInspectorTab,
} = await import("../renderer/components/InspectorPane.tsx");
const { resolveWorkStageDiffTarget, WorkStageDrawer } = await import(
  "../renderer/components/WorkGlassCard.tsx"
);
const { createElectronExtraActions } = await import(
  "../renderer/bridge/electron-actions.ts"
);
const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");

function makeHost(overrides: Partial<HostNode> = {}): HostNode {
  return {
    id: "local",
    name: "本机",
    isLocal: true,
    status: "online",
    endpoint: "http://127.0.0.1:0",
    projects: ["metis"],
    pendingCount: 0,
    runningCount: 0,
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionItem> = {}): SessionItem {
  return {
    id: "s-1",
    title: "Test Session",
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
    telemetry: {
      hostName: "本机",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: 0,
    },
    ...overrides,
  };
}

function makeSnapshotSlice(
  overrides: Partial<
    Pick<
      DesktopSnapshot,
      | "activeSessionId"
      | "activeWorkspace"
      | "draftSession"
      | "hosts"
      | "isLiveMode"
      | "sessions"
    >
  > = {},
) {
  return {
    isLiveMode: true,
    activeSessionId: null,
    activeWorkspace: null,
    draftSession: null,
    hosts: [makeHost()],
    sessions: [],
    ...overrides,
  };
}

test("DiffView passes cwd on working-tree diff for ACP, DSH, Draft, and sessionless empty workspaces", () => {
  const acpOpts = buildDiffQueryOpts({
    hostId: "local",
    sessionId: "acp-claude-1",
    cwd: "/home/dev/acp-repo",
    mode: "working-tree",
    summaryOnly: true,
  });
  assert.deepEqual(acpOpts, {
    hostId: "local",
    sessionId: "acp-claude-1",
    cwd: "/home/dev/acp-repo",
    mode: "working-tree",
    summaryOnly: true,
  });

  const acpDetailOpts = buildDiffQueryOpts({
    hostId: "local",
    sessionId: "acp-claude-1",
    cwd: "/home/dev/acp-repo",
    mode: "working-tree",
    path: "src/index.ts",
    fileIndex: 2,
  });
  assert.deepEqual(acpDetailOpts, {
    hostId: "local",
    sessionId: "acp-claude-1",
    cwd: "/home/dev/acp-repo",
    mode: "working-tree",
    path: "src/index.ts",
    fileIndex: 2,
  });

  const emptyWsOpts = buildDiffQueryOpts({
    hostId: "remote-1",
    cwd: "/srv/empty-repo",
    mode: "working-tree",
    summaryOnly: true,
  });
  assert.deepEqual(emptyWsOpts, {
    hostId: "remote-1",
    cwd: "/srv/empty-repo",
    mode: "working-tree",
    summaryOnly: true,
  });
  assert.equal("sessionId" in emptyWsOpts, false);

  const turnOpts = buildDiffQueryOpts({
    hostId: "local",
    sessionId: "s-1",
    cwd: "/home/dev/metis",
    mode: "turn",
    turnSeq: 7,
  });
  assert.deepEqual(turnOpts, {
    hostId: "local",
    sessionId: "s-1",
    mode: "turn",
    seq: 7,
  });
  assert.equal("cwd" in turnOpts, false);
});

test("DiffView resolves sessionless empty workspace context from snapshot.activeWorkspace and handles missing context", () => {
  const remoteHost = makeHost({
    id: "remote-1",
    name: "dev-box",
    isLocal: false,
  });
  const snapshot = makeSnapshotSlice({
    hosts: [makeHost(), remoteHost],
    activeSessionId: null,
    activeWorkspace: {
      hostId: "remote-1",
      project: "empty-repo",
      cwd: "/srv/empty-repo",
    },
  });

  const ctx = resolveDiffWorkspaceContext({
    nodeId: "local",
    workspaceId: "metis",
    sessionId: undefined,
    cwd: undefined,
    snapshot,
  });
  assert.equal(ctx.effectiveNodeId, "remote-1");
  assert.equal(ctx.effectiveWorkspaceId, "empty-repo");
  assert.equal(ctx.effectiveCwd, "/srv/empty-repo");
  assert.equal(ctx.effectiveSessionId, "");
  assert.equal(ctx.isSessionlessWorkspace, true);
  assert.equal(ctx.missingContext, false);
  assert.equal(ctx.hasSessionTarget, false);

  const emptyCtx = resolveDiffWorkspaceContext({
    nodeId: "local",
    workspaceId: "",
    sessionId: undefined,
    cwd: undefined,
    snapshot: makeSnapshotSlice({ isLiveMode: true }),
  });
  assert.equal(emptyCtx.missingContext, true);
});

test("FilesView allows browsing without a live DSH session (empty workspace, ACP, and unborrowed draft)", () => {
  const remoteHost = makeHost({
    id: "remote-2",
    name: "gpu-01",
    isLocal: false,
  });

  // 1. Sessionless 0-session empty workspace
  const emptyWsCtx = resolveFilesWorkspaceContext({
    nodeId: "local",
    sessionId: undefined,
    cwd: undefined,
    snapshot: makeSnapshotSlice({
      hosts: [makeHost(), remoteHost],
      activeWorkspace: {
        hostId: "remote-2",
        project: "docs",
        cwd: "/srv/docs",
        worktreePath: "/srv/docs-wt",
      },
    }),
  });
  assert.equal(emptyWsCtx.effectiveNodeId, "remote-2");
  assert.equal(emptyWsCtx.effectiveCwd, "/srv/docs-wt");
  assert.equal(emptyWsCtx.effectiveSessionId, undefined);
  assert.equal(emptyWsCtx.missingWorkspaceContext, false);
  assert.equal(emptyWsCtx.hasActiveComposer, false);
  assert.deepEqual(
    buildFilesRequestOpts(emptyWsCtx.effectiveNodeId, emptyWsCtx.effectiveCwd),
    { hostId: "remote-2", cwd: "/srv/docs-wt" },
  );

  // 2. ACP session clears effectiveSessionId so bridge routes via cwd directly
  const acpSession = makeSession({
    id: "acp-agy-9",
    cwd: "/home/dev/acp-work",
    hostId: "local",
  });
  const acpCtx = resolveFilesWorkspaceContext({
    nodeId: "local",
    sessionId: acpSession.id,
    cwd: acpSession.cwd,
    snapshot: makeSnapshotSlice({
      activeSessionId: acpSession.id,
      sessions: [acpSession],
    }),
  });
  assert.equal(acpCtx.isAcp, true);
  assert.equal(acpCtx.effectiveSessionId, undefined);
  assert.equal(acpCtx.effectiveCwd, "/home/dev/acp-work");
  assert.equal(acpCtx.missingWorkspaceContext, false);
  assert.equal(acpCtx.hasActiveComposer, true);

  // 3. Draft session with no borrowable DSH session still loads via cwd
  const draftSession = makeSession({
    id: "draft:1",
    isDraft: true,
    cwd: "/home/dev/fresh-repo",
  });
  const draftCtx = resolveFilesWorkspaceContext({
    nodeId: "local",
    sessionId: draftSession.id,
    cwd: draftSession.cwd,
    isDraftSession: true,
    snapshot: makeSnapshotSlice({
      draftSession,
    }),
  });
  assert.equal(draftCtx.isDraft, true);
  assert.equal(draftCtx.effectiveSessionId, undefined);
  assert.equal(draftCtx.effectiveCwd, "/home/dev/fresh-repo");
  assert.equal(draftCtx.missingWorkspaceContext, false);
  assert.equal(draftCtx.hasActiveComposer, true);

  // 4. Live DSH session preserves effectiveSessionId alongside cwd
  const dshSession = makeSession({
    id: "s-live-1",
    cwd: "/home/dev/metis",
  });
  const dshCtx = resolveFilesWorkspaceContext({
    nodeId: "local",
    sessionId: dshSession.id,
    cwd: dshSession.cwd,
    snapshot: makeSnapshotSlice({
      activeSessionId: dshSession.id,
      sessions: [dshSession],
    }),
  });
  assert.equal(dshCtx.effectiveSessionId, "s-live-1");
  assert.equal(dshCtx.effectiveCwd, "/home/dev/metis");
  assert.equal(dshCtx.missingWorkspaceContext, false);
  assert.equal(dshCtx.hasActiveComposer, true);

  // 5. Subagent session never forwards its own subagent ID or borrows another session ID
  const subagentSession = makeSession({
    id: "9c5b8f4c-76cd-4db6-b0ae-3065a563caf9",
    cwd: "/home/dev/metis",
    origin: "subagent",
    parentSessionId: dshSession.id,
  });
  const subCtx = resolveFilesWorkspaceContext({
    nodeId: "local",
    sessionId: subagentSession.id,
    cwd: subagentSession.cwd,
    snapshot: makeSnapshotSlice({
      activeSessionId: subagentSession.id,
      sessions: [subagentSession, dshSession],
    }),
  });
  assert.equal(subCtx.effectiveSessionId, undefined);
  assert.equal(subCtx.effectiveCwd, "/home/dev/metis");
  assert.equal(subCtx.missingWorkspaceContext, false);
  assert.equal(subCtx.hasActiveComposer, true);

  // 6. Missing both cwd and sessionId shows empty state
  const noneCtx = resolveFilesWorkspaceContext({
    nodeId: "local",
    sessionId: undefined,
    cwd: undefined,
    snapshot: makeSnapshotSlice(),
  });
  assert.equal(noneCtx.missingWorkspaceContext, true);
});

test("InspectorPane resolves minimal workspace header indicator and toggles tabs", () => {
  assert.equal(getWorkspaceDisplayLabel("/home/dev/metis/"), "metis");
  assert.equal(getWorkspaceDisplayLabel("C:\\Users\\dev\\repo\\"), "repo");
  assert.equal(getWorkspaceDisplayLabel(undefined, "fallback-ws"), "fallback-ws");

  const localCtx = resolveInspectorWorkspaceContext({
    nodeId: "local",
    workspaceId: "metis",
    cwd: "/home/dev/metis",
    hostName: "本机",
    snapshot: makeSnapshotSlice({ hosts: [makeHost()] }),
  });
  assert.equal(localCtx.headerIndicator, "metis");
  assert.equal(localCtx.headerTooltip, "/home/dev/metis");

  const remoteHost = makeHost({
    id: "remote-1",
    name: "prod-east",
    isLocal: false,
  });
  const remoteEmptyCtx = resolveInspectorWorkspaceContext({
    nodeId: "local",
    workspaceId: "metis",
    hostName: "本机",
    snapshot: makeSnapshotSlice({
      hosts: [makeHost(), remoteHost],
      activeWorkspace: {
        hostId: "remote-1",
        project: "service-api",
        cwd: "/srv/service-api",
      },
    }),
  });
  assert.equal(remoteEmptyCtx.effectiveNodeId, "remote-1");
  assert.equal(remoteEmptyCtx.effectiveCwd, "/srv/service-api");
  assert.equal(remoteEmptyCtx.headerIndicator, "prod-east/service-api");
  assert.equal(remoteEmptyCtx.headerTooltip, "prod-east · /srv/service-api");

  assert.equal(stepInspectorTab("diff", "next"), "files");
  assert.equal(stepInspectorTab("files", "next"), "diff");
  assert.equal(stepInspectorTab("diff", "prev"), "files");
  assert.equal(stepInspectorTab("files", "prev"), "diff");
});

test("FilesView keyboard tree flattening and j/k/h/l/Enter actions match Helix/Neovim/Zed behavior", () => {
  const tree: WorkspaceFileNode[] = [
    {
      name: "src",
      path: "src",
      kind: "dir",
      children: [
        { name: "app.ts", path: "src/app.ts", kind: "file" },
        {
          name: "utils",
          path: "src/utils",
          kind: "dir",
          children: [
            { name: "math.ts", path: "src/utils/math.ts", kind: "file" },
          ],
        },
      ],
    },
    { name: "README.md", path: "README.md", kind: "file" },
  ];

  const rows = flattenVisibleFileTree(tree, {
    src: true,
    "src/utils": false,
  });
  assert.deepEqual(
    rows.map((r) => ({
      path: r.path,
      depth: r.depth,
      parentPath: r.parentPath,
      firstChildPath: r.firstChildPath,
    })),
    [
      { path: "src", depth: 0, parentPath: null, firstChildPath: "src/app.ts" },
      { path: "src/app.ts", depth: 1, parentPath: "src", firstChildPath: null },
      { path: "src/utils", depth: 1, parentPath: "src", firstChildPath: null },
      { path: "README.md", depth: 0, parentPath: null, firstChildPath: null },
    ],
  );

  // j / k movement & clamping
  assert.deepEqual(resolveFileTreeKeyAction(rows, null, "j"), {
    type: "focus",
    path: "src",
  });
  assert.deepEqual(resolveFileTreeKeyAction(rows, null, "k"), {
    type: "focus",
    path: "README.md",
  });
  assert.deepEqual(resolveFileTreeKeyAction(rows, "src", "j"), {
    type: "focus",
    path: "src/app.ts",
  });
  assert.deepEqual(resolveFileTreeKeyAction(rows, "README.md", "ArrowDown"), {
    type: "focus",
    path: "README.md",
  });
  assert.deepEqual(resolveFileTreeKeyAction(rows, "src", "ArrowUp"), {
    type: "focus",
    path: "src",
  });

  // l / ArrowRight: expanded dir -> first child, collapsed dir -> expand, file -> open
  assert.deepEqual(resolveFileTreeKeyAction(rows, "src", "l"), {
    type: "focus",
    path: "src/app.ts",
  });
  const expandAction = resolveFileTreeKeyAction(rows, "src/utils", "ArrowRight");
  assert.equal(expandAction?.type, "expand");
  if (expandAction?.type === "expand") {
    assert.equal(expandAction.node.path, "src/utils");
  }
  assert.deepEqual(resolveFileTreeKeyAction(rows, "src/app.ts", "l"), {
    type: "open",
    path: "src/app.ts",
  });

  // h / ArrowLeft: expanded dir -> collapse, child/collapsed -> parent, root file -> null
  const collapseAction = resolveFileTreeKeyAction(rows, "src", "h");
  assert.equal(collapseAction?.type, "collapse");
  if (collapseAction?.type === "collapse") {
    assert.equal(collapseAction.node.path, "src");
  }
  assert.deepEqual(resolveFileTreeKeyAction(rows, "src/app.ts", "ArrowLeft"), {
    type: "focus",
    path: "src",
  });
  assert.deepEqual(resolveFileTreeKeyAction(rows, "src/utils", "h"), {
    type: "focus",
    path: "src",
  });
  assert.equal(resolveFileTreeKeyAction(rows, "README.md", "h"), null);

  // Enter: dir -> toggle, file -> open
  const toggleAction = resolveFileTreeKeyAction(rows, "src", "Enter");
  assert.equal(toggleAction?.type, "toggle");
  assert.deepEqual(resolveFileTreeKeyAction(rows, "README.md", "Enter"), {
    type: "open",
    path: "README.md",
  });
});

test("DiffView stepDiffFilePath handles ]f/[f wrapping and j/k clamping", () => {
  const files = [{ path: "a.ts" }, { path: "b.ts" }, { path: "c.ts" }];

  assert.equal(stepDiffFilePath([], null, "next"), null);
  assert.equal(stepDiffFilePath(files, null, "next"), "a.ts");
  assert.equal(stepDiffFilePath(files, null, "prev"), "c.ts");

  // Wrapping mode (]f / [f)
  assert.equal(stepDiffFilePath(files, "a.ts", "next", { wrap: true }), "b.ts");
  assert.equal(stepDiffFilePath(files, "c.ts", "next", { wrap: true }), "a.ts");
  assert.equal(stepDiffFilePath(files, "a.ts", "prev", { wrap: true }), "c.ts");

  // Clamping mode (j / k in file list)
  assert.equal(stepDiffFilePath(files, "c.ts", "next", { wrap: false }), "c.ts");
  assert.equal(stepDiffFilePath(files, "a.ts", "prev", { wrap: false }), "a.ts");
  assert.equal(stepDiffFilePath(files, "b.ts", "next", { wrap: false }), "c.ts");
});

test("sessionless FilesView and DiffView never inherit an unrelated background snapshot.activeSessionId", () => {
  const remoteHost = makeHost({
    id: "remote-other",
    name: "other-box",
    isLocal: false,
  });
  const unrelatedSession = makeSession({
    id: "s-unrelated",
    hostId: "remote-other",
    project: "other-proj",
    cwd: "/srv/other-repo",
  });
  const snapshot = makeSnapshotSlice({
    hosts: [makeHost(), remoteHost],
    activeSessionId: unrelatedSession.id,
    sessions: [unrelatedSession],
    activeWorkspace: {
      hostId: "remote-other",
      project: "other-proj",
      cwd: "/srv/other-repo",
    },
  });

  // FilesView with explicit cwd and omitted sessionId must stay sessionless
  const filesCtx = resolveFilesWorkspaceContext({
    nodeId: "local",
    cwd: "/home/dev/target-repo",
    snapshot,
  });
  assert.equal(filesCtx.rawSessionId, undefined);
  assert.equal(filesCtx.effectiveSessionId, undefined);
  assert.equal(filesCtx.effectiveNodeId, "local");
  assert.equal(filesCtx.effectiveCwd, "/home/dev/target-repo");
  assert.equal(filesCtx.missingWorkspaceContext, false);
  assert.equal(filesCtx.hasActiveComposer, false);
  assert.equal(
    buildFilesWorkspaceScopeKey({
      nodeId: filesCtx.effectiveNodeId,
      cwd: filesCtx.effectiveCwd,
      sessionId: filesCtx.effectiveSessionId,
    }),
    "local::cwd::/home/dev/target-repo",
  );

  // Non-existent sessionId against a populated snapshot must not enable quote-to-composer
  const ghostCtx = resolveFilesWorkspaceContext({
    nodeId: "local",
    sessionId: "s-missing",
    cwd: "/home/dev/target-repo",
    snapshot,
  });
  assert.equal(ghostCtx.hasActiveComposer, false);

  // DiffView with explicit cwd and omitted sessionId must keep rawSessionId empty
  const diffCtx = resolveDiffWorkspaceContext({
    hostId: "local",
    nodeId: "local",
    workspaceId: "target-repo",
    cwd: "/home/dev/target-repo",
    snapshot,
  });
  assert.equal(diffCtx.rawSessionId, "");
  assert.equal(diffCtx.effectiveSessionId, "");
  assert.equal(diffCtx.effectiveNodeId, "local");
  assert.equal(diffCtx.effectiveCwd, "/home/dev/target-repo");
  assert.equal(diffCtx.isSessionlessWorkspace, true);
  assert.equal(diffCtx.missingContext, false);
  assert.equal(diffCtx.hasSessionTarget, false);
});

test("electron-actions routes workspace RPCs directly via (hostId, cwd) without falling back to activeSessionId, while mode=turn still honors sessionId", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts.push(
    makeHost(),
    makeHost({ id: "remote-other", name: "other-box", isLocal: false }),
  );
  state.sessions = [
    makeSession({
      id: "s-unrelated",
      hostId: "remote-other",
      project: "other-proj",
      cwd: "/srv/other-repo",
    }),
    makeSession({
      id: "s-turn",
      hostId: "local",
      project: "metis",
      cwd: "/home/dev/metis",
    }),
  ];
  state.activeSessionId = "s-unrelated";
  state.activeWorkspace = {
    hostId: "remote-other",
    project: "other-proj",
    cwd: "/srv/other-repo",
  };

  const diffReqs: Record<string, unknown>[] = [];
  const filesReqs: Record<string, unknown>[] = [];
  const readReqs: Record<string, unknown>[] = [];
  const writeReqs: Record<string, unknown>[] = [];

  const actions = createElectronExtraActions({
    api: {
      workspace: {
        diff: async (req) => {
          diffReqs.push(req as unknown as Record<string, unknown>);
          return {
            ok: true,
            data: { scope: req.mode ?? "working-tree", isGitRepo: true, files: [] },
          };
        },
        files: async (req) => {
          filesReqs.push(req as unknown as Record<string, unknown>);
          return { ok: true, data: { path: "", entries: [] } };
        },
        readFile: async (req) => {
          readReqs.push(req as unknown as Record<string, unknown>);
          return { ok: true, data: { text: "hello", size: 5 } };
        },
        writeFile: async (req) => {
          writeReqs.push(req as unknown as Record<string, unknown>);
          return {
            ok: true,
            data: {
              path: req.path,
              sizeBytes: req.content.length,
              mtimeMs: 1000,
              sha256: "abc",
            },
          };
        },
      },
    },
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
  });

  // 1. Working-tree diff with explicit cwd routes via (local, /home/dev/work-a) with no sessionId
  await actions.getWorkspaceDiff("local", "work-a", {
    cwd: "/home/dev/work-a",
  });
  assert.equal(diffReqs.at(-1)?.nodeId, "local");
  assert.equal(diffReqs.at(-1)?.cwd, "/home/dev/work-a");
  assert.equal(diffReqs.at(-1)?.mode, "working-tree");
  assert.equal("sessionId" in (diffReqs.at(-1) ?? {}), false);

  // 2. getWorkspaceFiles with explicit cwd routes without sessionId
  await actions.getWorkspaceFiles("local", "src", undefined, {
    cwd: "/home/dev/work-a",
  });
  assert.equal(filesReqs.at(-1)?.nodeId, "local");
  assert.equal(filesReqs.at(-1)?.cwd, "/home/dev/work-a");
  assert.equal("sessionId" in (filesReqs.at(-1) ?? {}), false);

  // 3. searchWorkspaceFiles with explicit cwd routes without sessionId
  await actions.searchWorkspaceFiles("local", undefined, {
    cwd: "/home/dev/work-a",
    query: "index",
  });
  assert.equal(filesReqs.at(-1)?.nodeId, "local");
  assert.equal(filesReqs.at(-1)?.cwd, "/home/dev/work-a");
  assert.equal("sessionId" in (filesReqs.at(-1) ?? {}), false);

  // 4. readWorkspaceFile with explicit cwd routes without sessionId
  await actions.readWorkspaceFile("local", "README.md", undefined, {
    cwd: "/home/dev/work-a",
  });
  assert.equal(readReqs.at(-1)?.nodeId, "local");
  assert.equal(readReqs.at(-1)?.cwd, "/home/dev/work-a");
  assert.equal("sessionId" in (readReqs.at(-1) ?? {}), false);

  // 5. readWorkspaceFileDetail with explicit cwd routes without sessionId
  await actions.readWorkspaceFileDetail("local", "README.md", undefined, {
    cwd: "/home/dev/work-a",
    includeMedia: true,
  });
  assert.equal(readReqs.at(-1)?.nodeId, "local");
  assert.equal(readReqs.at(-1)?.cwd, "/home/dev/work-a");
  assert.equal("sessionId" in (readReqs.at(-1) ?? {}), false);

  // 6. writeWorkspaceFile with explicit req.cwd routes directly via (local, /home/dev/work-a)
  const writeRes = await actions.writeWorkspaceFile?.("local", {
    cwd: "/home/dev/work-a",
    path: "README.md",
    content: "updated",
  });
  assert.equal(writeRes?.ok, true);
  assert.equal(writeReqs.at(-1)?.nodeId, "local");
  assert.equal(writeReqs.at(-1)?.cwd, "/home/dev/work-a");

  // 7. mode === "turn" still honors explicit sessionId and activeSessionId fallback
  await actions.getWorkspaceDiff("local", "metis", {
    sessionId: "s-turn",
    mode: "turn",
    seq: 4,
  });
  assert.equal(diffReqs.at(-1)?.mode, "turn");
  assert.equal(diffReqs.at(-1)?.sessionId, "s-turn");
  assert.equal(diffReqs.at(-1)?.seq, 4);

  await actions.getWorkspaceDiff("local", "metis", {
    cwd: "/home/dev/metis",
    mode: "turn",
    seq: 9,
  });
  assert.equal(diffReqs.at(-1)?.mode, "turn");
  assert.equal(diffReqs.at(-1)?.sessionId, "s-unrelated");
  assert.equal(diffReqs.at(-1)?.seq, 9);
});

test("InspectorPane hides artifacts when sessionless and switches inline review actions", () => {
  // resolveVisibleInspectorTabs enforces ["diff", "files"] when sessionless
  assert.deepEqual(resolveVisibleInspectorTabs(3, "artifacts", true, false), [
    "diff",
    "files",
  ]);
  assert.deepEqual(resolveVisibleInspectorTabs(0, "diff", true, false), [
    "diff",
    "files",
  ]);
  assert.deepEqual(resolveVisibleInspectorTabs(3, "diff", true, true), [
    "diff",
    "files",
    "artifacts",
  ]);

  const comment: InlineDiffComment = {
    id: "c-1",
    filePath: "src/app.ts",
    line: 12,
    body: "请补充空值守卫",
  };
  const formatted = formatInlineDiffCommentsMarkdown([comment]);
  assert.match(formatted, /src\/app\.ts:12/);
  assert.match(formatted, /请补充空值守卫/);

  const snapshot = buildInitialLiveSnapshot();
  const s1 = makeSession({ id: "s-1", cwd: "/home/dev/metis" });
  snapshot.hosts = [makeHost()];
  snapshot.sessions = [s1];
  snapshot.activeSessionId = "s-1";

  const mockBridge = {
    getWorkspaceFiles: async () => [],
    getWorkspaceDiff: async () => ({
      scope: "working-tree" as const,
      isGitRepo: true,
      files: [],
    }),
  } as unknown as RendererBridge;

  const renderInspector = (element: React.ReactElement) =>
    renderToStaticMarkup(
      React.createElement(
        KeyboardProvider,
        null,
        React.createElement(
          MetisBridgeContext.Provider,
          {
            value: {
              bridge: mockBridge,
              snapshot,
              theme: "dark",
              setTheme: () => {},
            },
          },
          element,
        ),
      ),
    );

  // Sessionless review (even with artifacts prop):
  // hides artifacts tab, shows 复制评审意见 + 带着意见新建对话
  const sessionlessHtml = renderInspector(
    React.createElement(InspectorPane, {
      visible: true,
      nodeId: "local",
      workspaceId: "metis",
      cwd: "/home/dev/work-repo",
      hostName: "本机",
      activeTab: "artifacts",
      onChangeTab: () => {},
      artifacts: [
        {
          id: "art-1",
          sessionId: "s-1",
          kind: "document",
          name: "plan.md",
          relativePath: "plan.md",
          byteSize: 120,
          createdAtMs: 1_700_000_000_000,
          updatedAtMs: 1_700_000_000_000,
        },
      ],
      inlineComments: [comment],
      onAddComment: () => {},
      onRemoveComment: () => {},
      onSendComments: () => {},
      onCreateSessionWithComments: () => {},
      fullWidth: false,
      onToggleFullWidth: () => {},
      onClose: () => {},
    }),
  );
  assert.ok(sessionlessHtml.includes('data-testid="inspector-tab-diff"'));
  assert.ok(sessionlessHtml.includes('data-testid="inspector-tab-files"'));
  assert.ok(!sessionlessHtml.includes('data-testid="inspector-tab-artifacts"'));
  assert.ok(sessionlessHtml.includes('data-testid="diff-batch-copy"'));
  assert.ok(sessionlessHtml.includes("复制评审意见"));
  assert.ok(sessionlessHtml.includes('data-testid="diff-batch-new-session"'));
  assert.ok(sessionlessHtml.includes("带着意见新建对话"));
  assert.ok(!sessionlessHtml.includes('data-testid="diff-batch-send"'));

  // Session-bound review shows 发送至对话
  const sessionBoundHtml = renderInspector(
    React.createElement(InspectorPane, {
      visible: true,
      nodeId: "local",
      workspaceId: "metis",
      sessionId: "s-1",
      cwd: "/home/dev/metis",
      hostName: "本机",
      activeTab: "diff",
      onChangeTab: () => {},
      inlineComments: [comment],
      onAddComment: () => {},
      onRemoveComment: () => {},
      onSendComments: () => {},
      fullWidth: false,
      onToggleFullWidth: () => {},
      onClose: () => {},
    }),
  );
  assert.ok(sessionBoundHtml.includes('data-testid="diff-batch-send"'));
  assert.ok(sessionBoundHtml.includes("发送至对话"));
  assert.ok(!sessionBoundHtml.includes('data-testid="diff-batch-copy"'));
});

test("WorkStageDrawer resolves explicit hostId and linkedCwd for InspectorPane without inheriting unrelated activeSessionId", async () => {
  const detail: WorkDetailResponse = {
    ok: true,
    work: {
      id: "wrk_leak_check",
      title: "修复工作区 Diff 解耦",
      summary: "",
      livingSpec: "",
      status: "active",
      cadence: "once",
      cadenceState: {},
      projectKey: "work-target",
      revision: 1,
      traits: {},
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    },
    card: {
      workId: "wrk_leak_check",
      goal: "修复工作区 Diff 解耦",
      checklist: [],
      decisions: [],
      risks: [],
      openQuestions: [],
      latestArtifacts: [],
    },
    children: [],
    parents: [],
    parentProgress: {
      parentId: "wrk_leak_check",
      total: 0,
      done: 0,
      active: 0,
      review: 0,
      ready: 0,
      blocked: 0,
      shaping: 0,
      superseded: 0,
      composted: 0,
      completionRatio: 0,
      allChildrenTerminal: true,
    },
    edges: [],
    artifacts: [],
    runs: [],
    events: [],
    heritagePreview: {
      sourceWorkId: "wrk_leak_check",
      items: [],
    },
    mount: {
      id: "mnt_target",
      driver: "git_worktree",
      rootPath: "/home/dev/work-target",
      config: { hostId: "local" },
      createdAt: "2026-12-20T00:00:00.000Z",
    },
    linkedCwd: "/home/dev/work-target",
  };

  assert.deepEqual(resolveWorkStageDiffTarget("fallback-node", detail), {
    hostId: "local",
    workspaceId: "mnt_target",
    cwd: "/home/dev/work-target",
  });
  assert.deepEqual(
    resolveWorkStageDiffTarget("remote-box", {
      ...detail,
      mount: { ...detail.mount!, config: {} },
    }),
    {
      hostId: "remote-box",
      workspaceId: "mnt_target",
      cwd: "/home/dev/work-target",
    },
  );

  // Mount WorkStageDrawer in a minimal DOM with an unrelated activeSessionId and open the diff tab
  class MiniEvent {
    readonly type: string;
    readonly bubbles: boolean;
    defaultPrevented = false;
    propagationStopped = false;
    target: unknown = null;
    currentTarget: unknown = null;
    constructor(type: string, init?: { bubbles?: boolean }) {
      this.type = type;
      this.bubbles = Boolean(init?.bubbles);
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
    stopPropagation() {
      this.propagationStopped = true;
    }
  }
  class MiniTarget {
    private readonly listeners = new Map<
      string,
      Set<(e: MiniEvent) => void>
    >();
    addEventListener(type: string, fn: (e: MiniEvent) => void) {
      let set = this.listeners.get(type);
      if (!set) {
        set = new Set();
        this.listeners.set(type, set);
      }
      set.add(fn);
    }
    removeEventListener(type: string, fn: (e: MiniEvent) => void) {
      this.listeners.get(type)?.delete(fn);
    }
    protected getParentTarget(): MiniTarget | null {
      return null;
    }
    dispatchEvent(event: MiniEvent): boolean {
      if (!event.target) event.target = this;
      let cur: MiniTarget | null = this;
      while (cur) {
        event.currentTarget = cur;
        for (const fn of [...(cur.listeners.get(event.type) ?? [])]) {
          fn(event);
        }
        if (!event.bubbles || event.propagationStopped) break;
        cur = cur.getParentTarget();
      }
      return !event.defaultPrevented;
    }
  }
  class MiniNode extends MiniTarget {
    readonly nodeType: number;
    readonly nodeName: string;
    readonly ownerDocument: MiniDocument | null;
    parentNode: MiniNode | null = null;
    childNodes: MiniNode[] = [];
    nodeValue: string | null = null;
    constructor(nodeType: number, nodeName: string, doc: MiniDocument | null) {
      super();
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.ownerDocument = doc;
    }
    get firstChild(): MiniNode | null {
      return this.childNodes[0] ?? null;
    }
    get lastChild(): MiniNode | null {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    }
    get nextSibling(): MiniNode | null {
      if (!this.parentNode) return null;
      const idx = this.parentNode.childNodes.indexOf(this);
      return idx >= 0 ? (this.parentNode.childNodes[idx + 1] ?? null) : null;
    }
    get textContent(): string {
      if (this.nodeType === 3) return this.nodeValue ?? "";
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(val: string) {
      this.childNodes = [];
      if (val && this.ownerDocument) {
        this.appendChild(this.ownerDocument.createTextNode(val));
      }
    }
    protected override getParentTarget(): MiniTarget | null {
      return this.parentNode;
    }
    appendChild<T extends MiniNode>(child: T): T {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore<T extends MiniNode>(child: T, ref: MiniNode | null): T {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const idx = this.childNodes.indexOf(ref);
      child.parentNode = this;
      if (idx < 0) this.childNodes.push(child);
      else this.childNodes.splice(idx, 0, child);
      return child;
    }
    removeChild<T extends MiniNode>(child: T): T {
      const idx = this.childNodes.indexOf(child);
      if (idx >= 0) this.childNodes.splice(idx, 1);
      child.parentNode = null;
      return child;
    }
    contains(other: MiniNode | null): boolean {
      let cur = other;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
  }
  class MiniElement extends MiniNode {
    readonly tagName: string;
    readonly namespaceURI: string;
    readonly attrs = new Map<string, string>();
    readonly style: Record<string, string> = {};
    readonly dataset: Record<string, string> = {};
    tabIndex = 0;
    scrollTop = 0;
    constructor(
      tag: string,
      doc: MiniDocument,
      ns = "http://www.w3.org/1999/xhtml",
    ) {
      super(1, tag.toUpperCase(), doc);
      this.tagName = tag.toUpperCase();
      this.namespaceURI = ns;
    }
    get className(): string {
      return this.attrs.get("class") ?? "";
    }
    set className(v: string) {
      this.attrs.set("class", v);
    }
    setAttribute(name: string, value: string) {
      this.attrs.set(name, String(value));
    }
    getAttribute(name: string): string | null {
      return this.attrs.get(name) ?? null;
    }
    removeAttribute(name: string) {
      this.attrs.delete(name);
    }
    hasAttribute(name: string): boolean {
      return this.attrs.has(name);
    }
    focus() {
      if (this.ownerDocument) this.ownerDocument.activeElement = this;
    }
    click() {
      this.dispatchEvent(new MiniEvent("click", { bubbles: true }));
    }
    getBoundingClientRect() {
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 100,
        bottom: 30,
        width: 100,
        height: 30,
        toJSON: () => ({}),
      };
    }
    querySelector(selector: string): MiniElement | null {
      const m = /^\[([a-zA-Z0-9_-]+)="([^"]+)"\]$/.exec(selector.trim());
      if (!m) return null;
      const [, attr, val] = m;
      const walk = (node: MiniNode): MiniElement | null => {
        for (const child of node.childNodes) {
          if (child instanceof MiniElement) {
            if (child.getAttribute(attr!) === val) return child;
            const found = walk(child);
            if (found) return found;
          }
        }
        return null;
      };
      return walk(this);
    }
  }
  class MiniDocument extends MiniNode {
    readonly defaultView: MiniWindow;
    readonly documentElement: MiniElement;
    readonly head: MiniElement;
    readonly body: MiniElement;
    activeElement: MiniElement | null = null;
    visibilityState: "visible" | "hidden" = "visible";
    constructor(win: MiniWindow) {
      super(9, "#document", null);
      this.defaultView = win;
      this.documentElement = new MiniElement("html", this);
      this.head = new MiniElement("head", this);
      this.body = new MiniElement("body", this);
      this.appendChild(this.documentElement);
      this.documentElement.appendChild(this.head);
      this.documentElement.appendChild(this.body);
      this.activeElement = this.body;
    }
    hasFocus(): boolean {
      return true;
    }
    protected override getParentTarget(): MiniTarget | null {
      return this.defaultView;
    }
    createElement(tag: string) {
      return new MiniElement(tag, this);
    }
    createElementNS(ns: string, tag: string) {
      return new MiniElement(tag, this, ns);
    }
    createTextNode(text: string) {
      const n = new MiniNode(3, "#text", this);
      n.nodeValue = String(text);
      return n;
    }
    createComment(text: string) {
      const n = new MiniNode(8, "#comment", this);
      n.nodeValue = String(text);
      return n;
    }
    createDocumentFragment() {
      return new MiniNode(11, "#document-fragment", this);
    }
  }
  class MiniWindow extends MiniTarget {
    readonly document: MiniDocument;
    readonly navigator = {
      platform: "Linux x86_64",
      userAgent: "NodeTest",
      clipboard: { writeText: async () => {} },
    };
    innerWidth = 1280;
    innerHeight = 800;
    readonly HTMLIFrameElement = class HTMLIFrameElement {};
    constructor() {
      super();
      this.document = new MiniDocument(this);
    }
    setTimeout = (fn: () => void, ms?: number) =>
      globalThis.setTimeout(fn, ms) as unknown as number;
    clearTimeout = (id: number) => globalThis.clearTimeout(id);
    setInterval = (fn: () => void, ms?: number) =>
      globalThis.setInterval(fn, ms) as unknown as number;
    clearInterval = (id: number) => globalThis.clearInterval(id);
    requestAnimationFrame = (cb: (t: number) => void) =>
      this.setTimeout(() => cb(Date.now()), 0);
    cancelAnimationFrame = (id: number) => this.clearTimeout(id);
    getSelection = () => ({ isCollapsed: true, rangeCount: 0, toString: () => "" });
  }

  const win = new MiniWindow();
  const keys = [
    "window",
    "document",
    "navigator",
    "Node",
    "Element",
    "HTMLElement",
    "Event",
    "HTMLIFrameElement",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  const define = (k: string, value: unknown) =>
    Object.defineProperty(globalThis, k, {
      value,
      configurable: true,
      writable: true,
    });
  define("window", win);
  define("document", win.document);
  define("navigator", win.navigator);
  define("Node", MiniNode);
  define("Element", MiniElement);
  define("HTMLElement", MiniElement);
  define("Event", MiniEvent);
  define("HTMLIFrameElement", win.HTMLIFrameElement);
  define("requestAnimationFrame", win.requestAnimationFrame);
  define("cancelAnimationFrame", win.cancelAnimationFrame);
  define("IS_REACT_ACT_ENVIRONMENT", true);

  const { createRoot } = await import("react-dom/client");
  const container = win.document.createElement("div");
  win.document.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  const diffCalls: Array<{
    nodeId: string;
    workspaceId: string | undefined;
    opts: Record<string, unknown> | undefined;
  }> = [];

  const snapshot = buildInitialLiveSnapshot();
  snapshot.hosts = [
    makeHost({ id: "local", name: "本机", isLocal: true }),
    makeHost({ id: "remote-other", name: "other-box", isLocal: false }),
  ];
  snapshot.sessions = [
    makeSession({
      id: "s-unrelated-bg",
      hostId: "remote-other",
      project: "other-proj",
      cwd: "/srv/unrelated-repo",
    }),
  ];
  snapshot.activeSessionId = "s-unrelated-bg";
  snapshot.activeWorkspace = {
    hostId: "remote-other",
    project: "other-proj",
    cwd: "/srv/unrelated-repo",
  };

  const mockBridge = {
    getWorkDetail: async () => ({ ok: true as const, detail }),
    getWorkspaceDiff: async (
      nodeId: string,
      workspaceId?: string,
      opts?: Record<string, unknown>,
    ) => {
      diffCalls.push({ nodeId, workspaceId, opts });
      return {
        scope: "working-tree" as const,
        isGitRepo: true,
        files: [],
      };
    },
  } as unknown as RendererBridge;

  const inspectorTargets: Array<{
    hostId: string;
    cwd: string;
    project?: string;
    tab?: "diff" | "files";
  }> = [];

  try {
    await act(async () => {
      root.render(
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(
            MetisBridgeContext.Provider,
            {
              value: {
                bridge: mockBridge,
                snapshot,
                theme: "dark",
                setTheme: () => {},
              },
            },
            React.createElement(WorkStageDrawer, {
              nodeId: "local",
              work: detail.work,
              card: {
                cardId: "crd_leak_check",
                workId: detail.work.id,
                kind: "decision",
                attentionLevel: "L1",
                createdAt: detail.work.updatedAt,
                l1: {
                  badge: "进行中",
                  title: detail.work.title,
                  deltaLine: "",
                  risk: "low",
                  reversible: true,
                  intentionalFriction: false,
                  confidence: 1,
                  actions: [],
                },
                l2: {
                  rationale: "",
                  rejectedOptions: [],
                  semanticDiffChunks: [],
                  testProofs: [],
                  seamfulBlindspots: [],
                },
                l3: { artifactRefs: [], runIds: [], eventSeqRange: [0, 0] },
              },
              allWorks: [detail.work],
              hostWorkspaces: [],
              onQuickAction: async () => {},
              onRequestFriction: () => {},
              onMountWorkspace: async () => {},
              onInheritHeritage: async () => {},
              onOpenWorkInspector: (target) => {
                inspectorTargets.push(target);
              },
            }),
          ),
        ),
      );
    });

    const inspBtn = container.querySelector('[data-testid="work-stage-open-inspector"]');
    assert.ok(inspBtn, "expected WorkStageDrawer inspector button to be rendered");
    await act(async () => {
      inspBtn.click();
    });

    assert.equal(inspectorTargets.length, 1);
    assert.deepEqual(inspectorTargets[0], {
      hostId: "local",
      cwd: "/home/dev/work-target",
      project: "work-target",
      tab: "diff",
    });
    assert.equal(
      diffCalls.length,
      0,
      "WorkStageDrawer routes diff inspection cleanly to InspectorPane without leaking activeSessionId",
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    for (const k of keys) {
      const desc = saved.get(k);
      if (desc) Object.defineProperty(globalThis, k, desc);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  }
});
