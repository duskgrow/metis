import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { HostSessionSummary } from "@metis/protocol/runtime";
import type { DesktopSnapshot, SessionItem } from "../renderer/bridge/types.ts";
import type { ElectronDesktopApi } from "../renderer/bridge/electron-ipc-types.ts";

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
      specifier.startsWith("@xterm/") &&
      context.parentURL?.includes("/renderer/")
    ) {
      return {
        url: "data:text/javascript,export class Terminal {}; export class FitAddon {}; export class SearchAddon {}; export class Unicode11Addon {}; export class WebLinksAddon {}; export class WebglAddon {};",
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

const { isInternalMetisControlCwd, isInternalMetisSidecarCwd } = await import(
  "../renderer/bridge/path-utils.ts"
);
const {
  buildWorkBindingsByHostMap,
  filterTopLevelArchivedSessions,
  isHiddenInternalSessionItem,
  isSidebarSessionVisible,
} = await import("../renderer/bridge/session-tree.ts");
const { normalizeHostSessionSummaries } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { normalizeSessions, normalizeWorkspaces } = await import(
  "../renderer/bridge/dsh-normalizers.ts"
);
const { normalizeAcpSessionSummary } = await import(
  "../renderer/bridge/electron-acp.ts"
);
const { createElectronBridge } = await import(
  "../renderer/bridge/electron-bridge.ts"
);
const { recomputeHostCounts } = await import(
  "../renderer/bridge/snapshot-utils.ts"
);
const { createMockBridge } = await import("../renderer/bridge/mock-bridge.ts");
const { buildFixtureSnapshot } = await import(
  "../renderer/bridge/mock-fixtures.ts"
);
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const { Sidebar } = await import("../renderer/components/Sidebar.tsx");
const { ArchiveView } = await import("../renderer/components/ArchiveView.tsx");
const { WorkItemHomeView } = await import(
  "../renderer/components/WorkItemHomeView.tsx"
);
const { WorkLedgerView } = await import(
  "../renderer/components/WorkLedgerView.tsx"
);
const { CommandPalette } = await import(
  "../renderer/components/CommandPalette.tsx"
);
const { convertLegacyAcpSessionSummary, convertLegacyDshSessionSummary } =
  await import("../dist/node-rpc-runtime-fallback.js");
const { dispatchNodeRpc } = await import("../dist/node-rpc-dispatch.js");

test("P1-D: path guards & all 5 normalizers preserve origin='sidecar' while filtering internal workspaces and preserving work/scratch & worktrees", async () => {
  // 1. Pure renderer path guards (POSIX + Windows + worktree allowlist)
  assert.equal(isInternalMetisSidecarCwd("/home/u/.metis/work/sidecar"), true);
  assert.equal(
    isInternalMetisSidecarCwd("C:\\Users\\u\\.metis\\work\\sidecar"),
    true,
  );
  assert.equal(
    isInternalMetisSidecarCwd(
      "/home/u/.metis/worktrees/x/../../work/sidecar",
    ),
    true,
  );
  assert.equal(
    isInternalMetisSidecarCwd(
      "C:\\Users\\u\\.metis\\worktrees\\x\\..\\..\\work\\sidecar",
    ),
    true,
  );
  assert.equal(isInternalMetisSidecarCwd("/home/u/.metis/work/scratch"), false);
  assert.equal(
    isInternalMetisSidecarCwd("/home/u/.metis/worktrees/metis/feat-1"),
    false,
  );

  assert.equal(isInternalMetisControlCwd("/home/u/.metis/work/sidecar"), true);
  assert.equal(isInternalMetisControlCwd("/home/u/.metis/work/scratch"), true);
  assert.equal(isInternalMetisControlCwd("/home/u/.metis/acp-cwd"), true);
  assert.equal(
    isInternalMetisControlCwd("/home/u/.metis/acp-overlay/agy"),
    true,
  );
  assert.equal(
    isInternalMetisControlCwd(
      "/home/u/.metis/worktrees/x/../../work/scratch",
    ),
    true,
  );
  assert.equal(
    isInternalMetisControlCwd("/home/u/.metis/worktrees/metis/feat-1"),
    false,
  );
  assert.equal(isInternalMetisControlCwd("/home/u/project/metis"), false);

  // 2. normalizeWorkspaces strips internal control paths & keeps user repos + worktrees
  const wsData = normalizeWorkspaces({
    items: [
      { id: "ws-sidecar", title: "sidecar", path: "/home/u/.metis/work/sidecar" },
      { id: "ws-scratch", title: "scratch", path: "/home/u/.metis/work/scratch" },
      { id: "ws-acp-cwd", title: "acp-cwd", path: "/home/u/.metis/acp-cwd" },
      {
        id: "ws-acp-overlay",
        title: "acp-overlay",
        path: "/home/u/.metis/acp-overlay",
      },
      {
        id: "ws-wt",
        title: "feat-1",
        path: "/home/u/.metis/worktrees/metis/feat-1",
      },
      { id: "ws-real", title: "metis", path: "/home/u/project/metis" },
    ],
  });
  assert.deepEqual(
    wsData.entries.map((e) => e.id).sort(),
    ["ws-real", "ws-wt"],
  );

  // 3. Normalizer #1: normalizeHostSessionSummaries (electron-hydrate.ts)
  const baseSnap = buildFixtureSnapshot("normal");
  const host = baseSnap.hosts[0]!;
  const hydrated = normalizeHostSessionSummaries(
    [
      {
        sessionId: "sidecar-explicit",
        engineId: "acp:agy",
        protocol: "acp",
        cwd: "/home/u/project/metis",
        state: "idle",
        archived: false,
        origin: "sidecar",
        capabilities: {} as HostSessionSummary["capabilities"],
      },
      {
        sessionId: "sidecar-by-cwd",
        engineId: "dsh",
        protocol: "dsh",
        cwd: "/home/u/.metis/work/sidecar",
        state: "idle",
        archived: false,
        capabilities: {} as HostSessionSummary["capabilities"],
      },
      {
        sessionId: "scratch-work-run",
        engineId: "dsh",
        protocol: "dsh",
        cwd: "/home/u/.metis/work/scratch",
        state: "idle",
        archived: false,
        capabilities: {} as HostSessionSummary["capabilities"],
      },
    ],
    host,
    wsData,
    baseSnap,
  );
  assert.deepEqual(
    hydrated.map((s) => s.origin),
    ["sidecar", "sidecar", undefined],
  );

  // 4. Normalizer #2: normalizeSessions (dsh-normalizers.ts)
  const dshNorm = normalizeSessions(
    {
      items: [
        {
          sessionId: "dsh-sidecar-1",
          cwd: "/home/u/.metis/work/sidecar",
          origin: "sidecar",
        },
        { sessionId: "dsh-sidecar-2", cwd: "/home/u/.metis/work/sidecar" },
        { sessionId: "dsh-scratch-1", cwd: "/home/u/.metis/work/scratch" },
      ],
    },
    host,
    wsData,
    baseSnap,
  );
  assert.deepEqual(
    dshNorm.map((s) => s.origin),
    ["sidecar", "sidecar", undefined],
  );

  // 5. Normalizer #3: normalizeAcpSessionSummary (electron-acp.ts)
  const acpNorm1 = normalizeAcpSessionSummary(
    {
      sessionId: "acp-sidecar-1",
      driverId: "agy",
      cwd: "/home/u/.metis/work/sidecar",
      origin: "sidecar",
    },
    host,
  );
  const acpNorm2 = normalizeAcpSessionSummary(
    {
      sessionId: "acp-sidecar-2",
      driverId: "agy",
      cwd: "/home/u/.metis/work/sidecar",
    },
    host,
  );
  assert.equal(acpNorm1?.origin, "sidecar");
  assert.equal(acpNorm2?.origin, "sidecar");

  // 6. Normalizers #4 & #5: convertLegacyAcpSessionSummary & convertLegacyDshSessionSummary
  const legacyAcpSidecar = convertLegacyAcpSessionSummary({
    sessionId: "acp-legacy-sidecar",
    driverId: "agy",
    cwd: "/home/u/.metis/work/sidecar",
    origin: "sidecar",
  });
  assert.equal(legacyAcpSidecar?.origin, "sidecar");

  const legacyDshSidecar = convertLegacyDshSessionSummary(
    {
      sessionId: "dsh-legacy-sidecar",
      cwd: "/home/u/.metis/work/sidecar",
      running: false,
    },
    new Set(),
    new Set(),
  );
  assert.equal(legacyDshSidecar?.origin, "sidecar");

  // 7. Main-process RPC workspaces:list & listSessionsLegacyFallback filtering
  const fakeHandle = {
    openStream: () => ({
      async *[Symbol.asyncIterator]() {
        yield {
          type: "baseline",
          value: {
            items: [
              {
                id: "ws-sidecar",
                title: "sidecar",
                path: "/home/u/.metis/work/sidecar",
              },
              {
                id: "ws-scratch",
                title: "scratch",
                path: "/home/u/.metis/work/scratch",
              },
              {
                id: "ws-wt",
                title: "feat-x",
                path: "/home/u/.metis/worktrees/metis/feat-x",
              },
              { id: "ws-repo", title: "metis", path: "/home/u/project/metis" },
            ],
            archivedSessionIds: [],
            pinnedSessionIds: [],
          },
        };
      },
      dispose() {},
    }),
    invoke: async (_ns: string, _method: string) => ({
      items: [
        { sessionId: "dsh-sidecar-leak", cwd: "/home/u/.metis/work/sidecar" },
        { sessionId: "dsh-scratch-work", cwd: "/home/u/.metis/work/scratch" },
        { sessionId: "dsh-user-1", cwd: "/home/u/project/metis" },
      ],
    }),
    fetchJson: async (path: string) => {
      if (path.startsWith("/api/metis/runtime/sessions")) {
        throw Object.assign(new Error("HTTP 404 Not Found"), { status: 404 });
      }
      if (path.startsWith("/api/metis/acp/sessions")) {
        return {
          sessions: [
            {
              sessionId: "acp-sidecar-leak",
              driverId: "agy",
              cwd: "/home/u/.metis/work/sidecar",
              origin: "sidecar",
            },
            { sessionId: "acp-user-1", driverId: "agy", cwd: "/home/u/project/metis" },
          ],
        };
      }
      throw Object.assign(new Error("HTTP 404 Not Found"), { status: 404 });
    },
  };
  const rpcCtx = {
    handle: fakeHandle as never,
    streams: new Map(),
    waterfalls: new Map(),
    nextId: () => 1,
  };

  const wsRpc = await dispatchNodeRpc(rpcCtx, "workspaces:list", {});
  assert.equal(wsRpc.ok, true);
  const wsItems = (
    (wsRpc.data as { items: Array<{ id: string }> }).items ?? []
  ).map((i) => i.id);
  assert.deepEqual(wsItems.sort(), ["ws-repo", "ws-wt"]);

  const sessRpc = await dispatchNodeRpc(rpcCtx, "runtime:sessions", {});
  assert.equal(sessRpc.ok, true);
  const sessIds = (
    (sessRpc.data as { sessions: HostSessionSummary[] }).sessions ?? []
  ).map((s) => s.sessionId);
  assert.deepEqual(
    sessIds.sort(),
    ["acp-user-1", "dsh-scratch-work", "dsh-user-1"],
    "legacy fallback must strip Sidecar sessions while preserving user & work/scratch sessions",
  );

  // legacy sessions:list RPC also strips Sidecar sessions while keeping work/scratch
  const legacyListRpc = await dispatchNodeRpc(rpcCtx, "sessions:list", {});
  assert.equal(legacyListRpc.ok, true);
  const legacyListIds = (
    (legacyListRpc.data as { items: Array<{ sessionId: string }> }).items ?? []
  ).map((i) => i.sessionId);
  assert.deepEqual(
    legacyListIds.sort(),
    ["dsh-scratch-work", "dsh-user-1"],
    "sessions:list RPC must filter Sidecar sessions while keeping scratch and user sessions",
  );

  // recomputeHostCounts ignores running/approval Sidecar sessions
  const countSnap = buildFixtureSnapshot("normal");
  const targetHostId = countSnap.hosts[0]!.id;
  countSnap.sessions = [
    {
      ...countSnap.sessions[0]!,
      id: "sidecar-running-count-check",
      hostId: targetHostId,
      origin: "sidecar",
      cwd: "/home/u/.metis/work/sidecar",
      status: "running",
      archived: false,
    },
    {
      ...countSnap.sessions[0]!,
      id: "sidecar-approval-count-check",
      hostId: targetHostId,
      origin: "sidecar",
      cwd: "/home/u/.metis/work/sidecar",
      status: "approval",
      archived: false,
    },
  ];
  recomputeHostCounts(countSnap);
  assert.equal(countSnap.hosts[0]!.runningCount, 0);
  assert.equal(countSnap.hosts[0]!.pendingCount, 0);
});

test("P1-D: Sidebar, ArchiveView, CommandPalette, WorkItemHomeView, and WorkLedgerView hide Sidecar/internal sessions and preserve Work-bound parent-child dedup", () => {
  const baseSnap = buildFixtureSnapshot("normal");
  const baseSession = baseSnap.sessions[0]!;

  // Sidecar transient session (must never appear in Sidebar, ArchiveView, CommandPalette, or Work pickers)
  const sidecarSession: SessionItem = {
    ...baseSession,
    id: "ses-sidecar-secret",
    title: "SIDECAR_INTERNAL_SECRET",
    project: "sidecar",
    workspaceId: "ws-ghost-sidecar",
    cwd: "/home/u/.metis/work/sidecar",
    origin: "sidecar",
  };

  // Work-bound orchestrator + inherited worker child
  const boundOrch: SessionItem = {
    ...baseSession,
    id: "ses-work-orch",
    title: "WORK_BOUND_ORCHESTRATOR",
    roleId: "orchestrator",
    origin: undefined,
    parentSessionId: undefined,
  };
  const boundWorker: SessionItem = {
    ...baseSession,
    id: "ses-work-worker",
    title: "WORK_INHERITED_WORKER",
    origin: "subagent",
    parentSessionId: "ses-work-orch",
    roleId: "worker",
  };

  // Human independent conversations (active + archived)
  const humanActive: SessionItem = {
    ...baseSession,
    id: "ses-human-active",
    title: "HUMAN_INDEPENDENT",
    origin: undefined,
    parentSessionId: undefined,
  };
  const humanArchived: SessionItem = {
    ...baseSession,
    id: "ses-human-archived",
    title: "HUMAN_ARCHIVED",
    archived: true,
    origin: undefined,
    parentSessionId: undefined,
  };

  // Zero-workspace scratch Work session -> must NOT synthesize ghost 📁 scratch workspace
  const scratchWorkSession: SessionItem = {
    ...baseSession,
    id: "ses-scratch-work",
    title: "SCRATCH_ZERO_WS_SESSION",
    project: "scratch",
    workspaceId: undefined,
    cwd: "/home/u/.metis/work/scratch",
    origin: undefined,
    parentSessionId: undefined,
  };

  const localWork = baseSnap.workByNode!.local!;
  const unmountedWorkId = localWork.bridge!.standaloneWorks.find(
    (n) => n.workspaces.length === 0,
  )?.work.id;

  const snap: DesktopSnapshot = {
    ...baseSnap,
    sessions: [
      sidecarSession,
      boundOrch,
      boundWorker,
      humanActive,
      humanArchived,
      scratchWorkSession,
    ],
    workByNode: {
      ...baseSnap.workByNode,
      local: {
        ...localWork,
        bridge: {
          ...localWork.bridge!,
          sessionBindings: {
            [boundOrch.id]: "wrk_review_ipc",
            [boundWorker.id]: "wrk_review_ipc",
            ...(unmountedWorkId
              ? { [scratchWorkSession.id]: unmountedWorkId }
              : {}),
          },
        },
      },
    },
  };

  // Pure visibility predicate checks
  const byId = new Map(snap.sessions.map((s) => [s.id, s]));
  const bindingsMap = buildWorkBindingsByHostMap(snap.workByNode);
  assert.equal(isHiddenInternalSessionItem(sidecarSession), true);
  assert.equal(isSidebarSessionVisible(sidecarSession, byId, bindingsMap), false);
  assert.equal(isSidebarSessionVisible(boundOrch, byId, bindingsMap), true);
  assert.equal(isSidebarSessionVisible(boundWorker, byId, bindingsMap), true);
  assert.equal(isSidebarSessionVisible(humanActive, byId, bindingsMap), true);
  assert.deepEqual(
    filterTopLevelArchivedSessions([sidecarSession, humanArchived]).entries.map(
      (s) => s.id,
    ),
    ["ses-human-archived"],
  );

  const bridge = createMockBridge("normal");

  // Sidebar ('按项目') rendering: L0 overview defaults workspaces to 1-level collapsed & hides Sidecar
  const sidebarOverviewHtml = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(
        MetisBridgeContext.Provider,
        { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
        React.createElement(Sidebar, {
          snapshot: snap,
          canvasMode: "work_ledger",
          onSelectTab: () => {},
          onSelectSession: () => {},
          onArchiveToggle: () => {},
          onCreateSession: () => {},
          onOpenSettings: () => {},
        }),
      ),
    ),
  );
  assert.ok(
    sidebarOverviewHtml.includes('data-testid="sidebar-nav-overview"'),
    "Sidebar must render unified 全局总览 entry",
  );
  assert.equal(
    sidebarOverviewHtml.includes("SIDECAR_INTERNAL_SECRET"),
    false,
    "Sidecar session must never render in Sidebar",
  );
  assert.equal(
    sidebarOverviewHtml.includes('data-workspace-id="ws-ghost-sidecar"'),
    false,
  );
  assert.equal(
    sidebarOverviewHtml.includes('data-testid="sidebar-ws-works-scratch"'),
    false,
  );

  // Sidebar ('按项目') with active bound orchestrator auto-expands owning workspace & Work sessions
  const activeOrchSnap: DesktopSnapshot = {
    ...snap,
    activeSessionId: boundOrch.id,
  };
  const sidebarActiveHtml = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(
        MetisBridgeContext.Provider,
        {
          value: {
            bridge,
            snapshot: activeOrchSnap,
            theme: "dark",
            setTheme: () => {},
          },
        },
        React.createElement(Sidebar, {
          snapshot: activeOrchSnap,
          canvasMode: "session",
          onSelectTab: () => {},
          onSelectSession: () => {},
          onArchiveToggle: () => {},
          onCreateSession: () => {},
          onOpenSettings: () => {},
        }),
      ),
    ),
  );
  assert.equal(
    sidebarActiveHtml.includes("SIDECAR_INTERNAL_SECRET"),
    false,
    "Sidecar session must never render in expanded Sidebar",
  );
  assert.equal(
    sidebarActiveHtml.includes('data-workspace-id="ws-ghost-sidecar"'),
    false,
  );
  assert.ok(
    sidebarActiveHtml.includes("WORK_BOUND_ORCHESTRATOR"),
    "Work-bound orchestrator must render under auto-expanded Work",
  );
  assert.ok(
    sidebarActiveHtml.includes("HUMAN_INDEPENDENT"),
    "Human session must render in 独立对话 inside auto-expanded workspace",
  );
  assert.equal(
    sidebarActiveHtml.includes('data-testid="sidebar-ws-works-scratch"'),
    false,
  );

  // ArchiveView excludes Sidecar while keeping human archived
  const archiveHtml = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(
        MetisBridgeContext.Provider,
        { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
        React.createElement(ArchiveView, {
          snapshot: snap,
          onBack: () => {},
          onSelectSession: () => {},
        }),
      ),
    ),
  );
  assert.equal(archiveHtml.includes("SIDECAR_INTERNAL_SECRET"), false);
  assert.ok(archiveHtml.includes("HUMAN_ARCHIVED"));

  // CommandPalette excludes Sidecar
  const paletteHtml = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(
        MetisBridgeContext.Provider,
        { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
        React.createElement(CommandPalette, {
          open: true,
          snapshot: snap,
          theme: "dark",
          onClose: () => {},
          onSelectSession: () => {},
          onCreateSession: () => {},
          onToggleSidebar: () => {},
          onToggleDiffPanel: () => {},
          onToggleTerminal: () => {},
          onToggleTheme: () => {},
          onOpenSettings: () => {},
        }),
      ),
    ),
  );
  assert.equal(paletteHtml.includes("SIDECAR_INTERNAL_SECRET"), false);

  // WorkItemHomeView deduplicates attached child worker & excludes sidecar from unbound dropdown
  const workHomeHtml = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(
        MetisBridgeContext.Provider,
        { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
        React.createElement(WorkItemHomeView, {
          workId: "wrk_review_ipc",
          nodeId: "local",
          bridgeData: snap.workByNode!.local!.bridge!,
          allWorks: snap.workByNode!.local!.works!,
          sessions: snap.sessions,
          hostWorkspaces: snap.hosts[0]!.workspaceEntries ?? [],
          onBack: () => {},
          onSelectWork: () => {},
          onSelectSession: () => {},
          onCreateWorkSession: () => {},
        }),
      ),
    ),
  );
  assert.ok(workHomeHtml.includes("WORK_BOUND_ORCHESTRATOR"));
  const workerMatches = workHomeHtml.match(/WORK_INHERITED_WORKER/g) ?? [];
  assert.equal(
    workerMatches.length,
    1,
    "attached worker must not duplicate as top-level bound session card",
  );
  assert.equal(workHomeHtml.includes("SIDECAR_INTERNAL_SECRET"), false);

  // WorkLedgerView excludes sidecar & omits ask-metis button when onAskMetis is not passed
  const ledgerHtml = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(
        MetisBridgeContext.Provider,
        { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
        React.createElement(WorkLedgerView, {
          snapshot: snap,
          selectedWorkId: null,
          onSelectWorkId: () => {},
          onSelectSession: () => {},
        }),
      ),
    ),
  );
  assert.equal(ledgerHtml.includes("SIDECAR_INTERNAL_SECRET"), false);
  assert.equal(ledgerHtml.includes('data-testid="ledger-ask-metis-btn"'), false);

  // Workspace with 0 mounted Works must NOT duplicate a session claimed by another workspace's Work
  const repoBClaimedSession: SessionItem = {
    ...baseSession,
    id: "ses-repo-b-claimed-by-metis-work",
    title: "REPO_B_CLAIMED_ONCE",
    hostId: "local",
    project: "repo-b",
    cwd: "/home/u/project/repo-b",
    archived: false,
    isDraft: false,
    status: "idle",
  };
  const snapWithRepoB: DesktopSnapshot = {
    ...snap,
    activeSessionId: repoBClaimedSession.id,
    hosts: [
      {
        ...snap.hosts[0]!,
        workspaceEntries: [
          ...(snap.hosts[0]!.workspaceEntries ?? []),
          {
            id: "ws-repo-b",
            project: "repo-b",
            cwd: "/home/u/project/repo-b",
            isGitRepo: false,
            branch: "",
          },
        ],
      },
    ],
    sessions: [...snap.sessions, repoBClaimedSession],
    workByNode: {
      local: {
        ...snap.workByNode!.local!,
        bridge: {
          ...snap.workByNode!.local!.bridge!,
          sessionBindings: {
            ...snap.workByNode!.local!.bridge!.sessionBindings,
            [repoBClaimedSession.id]: "wrk_review_ipc",
          },
        },
      },
    },
  };
  const sidebarDedupHtml = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(
        MetisBridgeContext.Provider,
        {
          value: {
            bridge,
            snapshot: snapWithRepoB,
            theme: "dark",
            setTheme: () => {},
          },
        },
        React.createElement(Sidebar, {
          snapshot: snapWithRepoB,
          canvasMode: "session",
          onSelectTab: () => {},
          onSelectSession: () => {},
          onArchiveToggle: () => {},
          onCreateSession: () => {},
          onOpenSettings: () => {},
        }),
      ),
    ),
  );
  const repoBMatches = sidebarDedupHtml.match(/REPO_B_CLAIMED_ONCE/g) ?? [];
  assert.equal(
    repoBMatches.length,
    1,
    "claimed session whose cwd workspace has 0 mounted Works must render ONLY once under its owning Work",
  );
  assert.ok(
    sidebarDedupHtml.includes('data-empty-workspace="true" data-workspace-id="ws-repo-b"'),
    "repo-b workspace must remain empty when its only session is claimed by metis Work",
  );
});

test("P1-D: electron-bridge blocks Sidecar sessions in upsertMissingSessionFromSummary", async () => {
  let streamListener: ((batch: unknown) => void) | undefined;
  const baseBridgeSnap = buildFixtureSnapshot("normal");
  const initialWorkBridge = baseBridgeSnap.workByNode!.local!.bridge!;

  const api: ElectronDesktopApi = {
    config: {
      get: async () => ({
        ok: true,
        data: {
          deviceId: "dev-p1d",
          publicKeyPem: "pk-p1d",
          enableLocalPrivate: true,
        },
      }),
      update: async () => ({ ok: true, data: {} }),
    },
    workbench: {
      snapshot: async () => ({
        ok: true,
        data: {
          deviceId: "dev-p1d",
          publicKeyPem: "pk-p1d",
          hubConnected: false,
          nodes: [
            {
              id: "local",
              name: "Local",
              kind: "local-private",
              status: "online",
            },
          ],
        },
      }),
    },
    stream: {
      onBatch: (listener) => {
        streamListener = listener as (batch: unknown) => void;
        return () => {};
      },
    },
    workspaces: {
      list: async () => ({
        ok: true,
        data: {
          items: [
            {
              id: "ws-sidecar",
              title: "sidecar",
              path: "/home/u/.metis/work/sidecar",
            },
            { id: "ws-metis", title: "metis", path: "/home/u/project/metis" },
          ],
          archivedSessionIds: [],
          pinnedSessionIds: [],
        },
      }),
    },
    runtime: {
      engines: async () => ({ ok: true, data: { engines: [] } }),
      sessions: async () => ({
        ok: true,
        data: {
          sessions: [
            {
              sessionId: "ses-human-1",
              engineId: "dsh",
              protocol: "dsh",
              cwd: "/home/u/project/metis",
              state: "idle",
              archived: false,
              capabilities: {},
            },
          ],
        },
      }),
      sessionEvents: async ({ sessionId }) => {
        if (sessionId === "acp-agy-sidecar-leaked-direct") {
          return {
            ok: true,
            data: {
              sessionId,
              state: "idle",
              events: [],
              lastSeq: 1,
              session: {
                sessionId,
                engineId: "acp:agy",
                protocol: "acp",
                cwd: "/home/u/.metis/work/sidecar",
                origin: "sidecar",
                state: "idle",
                archived: false,
                capabilities: {},
              },
            },
          };
        }
        return {
          ok: true,
          data: {
            sessionId,
            state: "running",
            events: [],
            lastSeq: 1,
          },
        };
      },
    },
    work: {
      bridge: async () => ({
        ok: true,
        data: initialWorkBridge,
      }),
      digest: async () => ({
        ok: true,
        data: baseBridgeSnap.workByNode!.local!.digest!,
      }),
      list: async () => ({
        ok: true,
        data: {
          ok: true,
          works: baseBridgeSnap.workByNode!.local!.works!,
          cardsByWorkId: baseBridgeSnap.workByNode!.local!.cardsByWorkId!,
          total: baseBridgeSnap.workByNode!.local!.works!.length,
        },
      }),
    },
  } as unknown as ElectronDesktopApi;

  const bridge = createElectronBridge(api, { longPollWaitMs: 50 });
  try {
    await new Promise((r) => setTimeout(r, 30));
    await bridge.selectSession("acp-agy-sidecar-leaked-direct");
    await new Promise((r) => setTimeout(r, 20));
    const snapAfterSidecarSelect = await bridge.getSnapshot();
    assert.equal(
      snapAfterSidecarSelect.sessions.some(
        (s) => s.id === "acp-agy-sidecar-leaked-direct",
      ),
      false,
      "upsertMissingSessionFromSummary must reject Sidecar sessions",
    );
  } finally {
    streamListener?.({
      seq: 99,
      flushedAt: Date.now(),
      events: [
        {
          type: "workbench:snapshot",
          timestamp: Date.now(),
          payload: {
            deviceId: "dev-p1d",
            publicKeyPem: "pk-p1d",
            hubConnected: false,
            nodes: [
              {
                id: "local",
                name: "Local",
                kind: "local-private",
                status: "offline",
              },
            ],
          },
        },
      ],
    });
    await new Promise((r) => setTimeout(r, 10));
  }
});
