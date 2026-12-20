import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import type {
  DesktopSnapshot,
  HostNode,
  SessionItem,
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
  resolveDiffWorkspaceContext,
  stepDiffFilePath,
} = await import("../renderer/components/DiffView.tsx");
const {
  buildFilesRequestOpts,
  flattenVisibleFileTree,
  resolveFileTreeKeyAction,
  resolveFilesWorkspaceContext,
} = await import("../renderer/components/FilesView.tsx");
const {
  getWorkspaceDisplayLabel,
  resolveInspectorWorkspaceContext,
  stepInspectorTab,
} = await import("../renderer/components/InspectorPane.tsx");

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

  // 5. Subagent session never forwards its own subagent ID as effectiveSessionId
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
  assert.equal(subCtx.effectiveSessionId, "s-live-1");
  assert.equal(subCtx.effectiveCwd, "/home/dev/metis");
  assert.equal(subCtx.missingWorkspaceContext, false);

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
