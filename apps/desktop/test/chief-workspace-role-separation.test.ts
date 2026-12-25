import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { HostSessionSummary } from "@metis/protocol/runtime";
import type {
  ChiefMessageDto,
  ChiefNodeState,
  DesktopSnapshot,
  SessionItem,
} from "../renderer/bridge/types.ts";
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

const {
  isInternalMetisChiefCwd,
  isInternalMetisControlCwd,
} = await import("../renderer/bridge/path-utils.ts");
const {
  buildWorkBindingsByHostMap,
  filterTopLevelArchivedSessions,
  isChiefBackingSessionItem,
  isSidebarSessionVisible,
} = await import("../renderer/bridge/session-tree.ts");
const { normalizeHostSessionSummaries } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const {
  normalizeSessions,
  normalizeWorkspaces,
} = await import("../renderer/bridge/dsh-normalizers.ts");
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
const {
  ChiefDelegationCard,
  isDelegationActiveStatus,
  isDelegationTerminalStatus,
  statusToneForString,
} = await import("../renderer/components/MetisChiefInlineCards.tsx");
const { MetisChiefSurface } = await import(
  "../renderer/components/MetisChiefSurface.tsx"
);
const {
  convertLegacyAcpSessionSummary,
  convertLegacyDshSessionSummary,
} = await import("../dist/node-rpc-runtime-fallback.js");
const { dispatchNodeRpc } = await import("../dist/node-rpc-dispatch.js");

function makeChiefNode(overrides: Partial<ChiefNodeState> = {}): ChiefNodeState {
  return {
    supported: true,
    hydration: "ready",
    status: "idle",
    thread: {
      id: "main",
      activeSessionId: "chief-backing-1",
      activeEngine: "acp:agy",
      activeProvider: "acp:agy",
      activeModel: "gemini-4-neon",
      activeEffort: "high",
      memorySnapshot: {
        userPreferences: [],
        activeDecisions: [],
        openThreads: [],
        recentRolloverDigest: "",
      },
      memoryUpdatedAt: null,
      memoryCoveredSeq: 0,
      contextWatermark: 0.2,
      rolloverCount: 0,
      lastWorkEventSeq: 0,
      lastWsCatalogHash: "",
      revision: 1,
      createdAt: "2026-12-25T00:00:00.000Z",
      updatedAt: "2026-12-25T00:00:00.000Z",
    },
    messages: [],
    hasMoreBefore: false,
    latestSeq: 0,
    latestEventSeq: 0,
    liveTurn: null,
    activeDelegations: [],
    queuedMessages: [],
    pendingAttentionCount: 0,
    recentRollovers: [],
    error: null,
    ...overrides,
  };
}

test("Work 5 (Stream A.2): path guards & all 5 normalizers preserve origin='chief' while filtering internal workspaces and preserving worktrees", async () => {
  // 1. Pure renderer path guards (POSIX + Windows + worktree allowlist)
  assert.equal(isInternalMetisChiefCwd("/home/u/.metis/work/chief"), true);
  assert.equal(isInternalMetisChiefCwd("C:\\Users\\u\\.metis\\work\\chief"), true);
  assert.equal(isInternalMetisChiefCwd("/home/u/.metis/worktrees/x/../../work/chief"), true);
  assert.equal(
    isInternalMetisChiefCwd("C:\\Users\\u\\.metis\\worktrees\\x\\..\\..\\work\\chief"),
    true,
  );
  assert.equal(isInternalMetisChiefCwd("/home/u/.metis/work/scratch"), false);
  assert.equal(isInternalMetisChiefCwd("/home/u/.metis/worktrees/metis/feat-1"), false);

  assert.equal(isInternalMetisControlCwd("/home/u/.metis/work/chief"), true);
  assert.equal(isInternalMetisControlCwd("/home/u/.metis/work/scratch"), true);
  assert.equal(isInternalMetisControlCwd("/home/u/.metis/acp-cwd"), true);
  assert.equal(isInternalMetisControlCwd("/home/u/.metis/acp-overlay/agy"), true);
  assert.equal(isInternalMetisControlCwd("/home/u/.metis/worktrees/x/../../work/scratch"), true);
  assert.equal(isInternalMetisControlCwd("/home/u/.metis/worktrees/metis/feat-1"), false);
  assert.equal(isInternalMetisControlCwd("/home/u/project/metis"), false);

  // 2. normalizeWorkspaces strips internal control paths & keeps user repos + worktrees
  const wsData = normalizeWorkspaces({
    items: [
      { id: "ws-chief", title: "chief", path: "/home/u/.metis/work/chief" },
      { id: "ws-scratch", title: "scratch", path: "/home/u/.metis/work/scratch" },
      { id: "ws-acp-cwd", title: "acp-cwd", path: "/home/u/.metis/acp-cwd" },
      { id: "ws-acp-overlay", title: "acp-overlay", path: "/home/u/.metis/acp-overlay" },
      { id: "ws-wt", title: "feat-1", path: "/home/u/.metis/worktrees/metis/feat-1" },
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
        sessionId: "chief-explicit",
        engineId: "acp:agy",
        protocol: "acp",
        cwd: "/home/u/project/metis",
        state: "idle",
        archived: false,
        origin: "chief",
        capabilities: {} as HostSessionSummary["capabilities"],
      },
      {
        sessionId: "chief-by-cwd",
        engineId: "dsh",
        protocol: "dsh",
        cwd: "/home/u/.metis/work/chief",
        state: "idle",
        archived: false,
        capabilities: {} as HostSessionSummary["capabilities"],
      },
      {
        sessionId: "chief-by-role",
        engineId: "acp:agy",
        protocol: "acp",
        cwd: "/home/u/project/metis",
        state: "idle",
        archived: false,
        roleId: "chief",
        capabilities: {} as HostSessionSummary["capabilities"],
      },
    ],
    host,
    wsData,
    baseSnap,
  );
  assert.deepEqual(
    hydrated.map((s) => s.origin),
    ["chief", "chief", "chief"],
  );

  // 4. Normalizer #2: normalizeSessions (dsh-normalizers.ts)
  const dshNorm = normalizeSessions(
    {
      items: [
        { sessionId: "dsh-chief-1", cwd: "/home/u/.metis/work/chief", origin: "chief" },
        { sessionId: "dsh-chief-2", cwd: "/home/u/.metis/work/chief" },
        { sessionId: "dsh-chief-3", cwd: "/home/u/project/metis", roleId: "chief" },
      ],
    },
    host,
    wsData,
    baseSnap,
  );
  assert.deepEqual(
    dshNorm.map((s) => s.origin),
    ["chief", "chief", "chief"],
  );

  // 5. Normalizer #3: normalizeAcpSessionSummary (electron-acp.ts)
  const acpNorm1 = normalizeAcpSessionSummary(
    { sessionId: "acp-chief-1", driverId: "agy", cwd: "/home/u/.metis/work/chief", origin: "chief" },
    host,
  );
  const acpNorm2 = normalizeAcpSessionSummary(
    { sessionId: "acp-chief-2", driverId: "agy", cwd: "/home/u/project/metis", roleId: "chief" },
    host,
  );
  assert.equal(acpNorm1?.origin, "chief");
  assert.equal(acpNorm2?.origin, "chief");

  // 6. Normalizers #4 & #5: convertLegacyAcpSessionSummary & convertLegacyDshSessionSummary
  const legacyAcpChief = convertLegacyAcpSessionSummary({
    sessionId: "acp-legacy-chief",
    driverId: "agy",
    cwd: "/home/u/.metis/work/chief",
    origin: "chief",
    roleId: "chief",
  });
  assert.equal(legacyAcpChief?.origin, "chief");
  assert.equal(legacyAcpChief?.roleId, "chief");

  const legacyDshChief = convertLegacyDshSessionSummary(
    {
      sessionId: "dsh-legacy-chief",
      cwd: "/home/u/.metis/work/chief",
      running: false,
    },
    new Set(),
    new Set(),
  );
  assert.equal(legacyDshChief?.origin, "chief");

  // 7. Main-process RPC workspaces:list & listSessionsLegacyFallback filtering
  const fakeHandle = {
    openStream: () => ({
      async *[Symbol.asyncIterator]() {
        yield {
          type: "baseline",
          value: {
            items: [
              { id: "ws-chief", title: "chief", path: "/home/u/.metis/work/chief" },
              { id: "ws-scratch", title: "scratch", path: "/home/u/.metis/work/scratch" },
              { id: "ws-wt", title: "feat-x", path: "/home/u/.metis/worktrees/metis/feat-x" },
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
        { sessionId: "dsh-chief-leak", cwd: "/home/u/.metis/work/chief" },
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
            { sessionId: "acp-chief-leak", driverId: "agy", cwd: "/home/u/.metis/work/chief", origin: "chief" },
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
  const wsItems = ((wsRpc.data as { items: Array<{ id: string }> }).items ?? []).map((i) => i.id);
  assert.deepEqual(wsItems.sort(), ["ws-repo", "ws-wt"]);

  const sessRpc = await dispatchNodeRpc(rpcCtx, "runtime:sessions", {});
  assert.equal(sessRpc.ok, true);
  const sessIds = ((sessRpc.data as { sessions: HostSessionSummary[] }).sessions ?? []).map(
    (s) => s.sessionId,
  );
  assert.deepEqual(
    sessIds.sort(),
    ["acp-user-1", "dsh-scratch-work", "dsh-user-1"],
    "legacy fallback must strip Chief sessions while preserving user & work/scratch sessions",
  );

  // Reviewer P2-6 regression: legacy sessions:list RPC also strips Chief sessions
  const legacyListRpc = await dispatchNodeRpc(rpcCtx, "sessions:list", {});
  assert.equal(legacyListRpc.ok, true);
  const legacyListIds = (
    (legacyListRpc.data as { items: Array<{ sessionId: string }> }).items ?? []
  ).map((i) => i.sessionId);
  assert.deepEqual(
    legacyListIds.sort(),
    ["dsh-scratch-work", "dsh-user-1"],
    "sessions:list RPC must filter Chief sessions while keeping scratch and user sessions",
  );

  // Reviewer P2-6 regression: recomputeHostCounts ignores running/approval Chief backing sessions
  const countSnap = buildFixtureSnapshot("normal");
  const targetHostId = countSnap.hosts[0]!.id;
  countSnap.sessions = [
    {
      ...countSnap.sessions[0]!,
      id: "chief-running-count-check",
      hostId: targetHostId,
      origin: "chief",
      roleId: "chief",
      cwd: "/home/u/.metis/work/chief",
      status: "running",
      archived: false,
    },
    {
      ...countSnap.sessions[0]!,
      id: "chief-approval-count-check",
      hostId: targetHostId,
      origin: "chief",
      roleId: "chief",
      cwd: "/home/u/.metis/work/chief",
      status: "approval",
      archived: false,
    },
  ];
  recomputeHostCounts(countSnap);
  assert.equal(countSnap.hosts[0]!.runningCount, 0);
  assert.equal(countSnap.hosts[0]!.pendingCount, 0);
});

test("Work 5 (Stream A.2 + B.3): Sidebar, ArchiveView, CommandPalette, WorkItemHomeView, and WorkLedgerView enforce Layer 1-4 containment and parent-child dedup", () => {
  const baseSnap = buildFixtureSnapshot("normal");
  const baseSession = baseSnap.sessions[0]!;

  // Layer 1: Chief backing session (even if leaked with work/chief cwd)
  const layer1Chief: SessionItem = {
    ...baseSession,
    id: "ses-l1-chief",
    title: "L1_CHIEF_SECRET",
    project: "chief",
    workspaceId: "ws-ghost-chief",
    cwd: "/home/u/.metis/work/chief",
    origin: "chief",
    roleId: "chief",
  };

  // Layer 2: Chief-delegated orchestrator bound to wrk_review_ipc + inherited worker also bound to wrk_review_ipc
  const layer2Orch: SessionItem = {
    ...baseSession,
    id: "ses-l2-orch",
    title: "L2_BOUND_ORCHESTRATOR",
    origin: "subagent",
    parentSessionId: "ses-l1-chief",
    delegatedByChief: true,
    roleId: "orchestrator",
  };
  const layer2Worker: SessionItem = {
    ...baseSession,
    id: "ses-l2-worker",
    title: "L2_INHERITED_WORKER",
    origin: "subagent",
    parentSessionId: "ses-l2-orch",
    roleId: "worker",
  };

  // Layer 3: 10 ephemeral Chief-delegated explorers (active + archived) with NO workId
  const layer3Ephemerals: SessionItem[] = Array.from({ length: 10 }, (_, idx) => ({
    ...baseSession,
    id: `ses-l3-exp-${idx + 1}`,
    title: `L3_EPHEMERAL_SCOUT_${idx + 1}`,
    origin: "subagent" as const,
    parentSessionId: "ses-l1-chief",
    delegatedByChief: true,
    roleId: "explorer",
    archived: idx === 9,
  }));

  // Layer 4: Human independent conversation (active + archived)
  const layer4HumanActive: SessionItem = {
    ...baseSession,
    id: "ses-l4-human-active",
    title: "L4_HUMAN_INDEPENDENT",
    delegatedByChief: undefined,
    origin: undefined,
    parentSessionId: undefined,
  };
  const layer4HumanArchived: SessionItem = {
    ...baseSession,
    id: "ses-l4-human-archived",
    title: "L4_HUMAN_ARCHIVED",
    archived: true,
    delegatedByChief: undefined,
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
    delegatedByChief: true,
    origin: "subagent",
    parentSessionId: "ses-l1-chief",
  };

  const localWork = baseSnap.workByNode!.local!;
  const unmountedWorkId = localWork.bridge!.standaloneWorks.find(
    (n) => n.workspaces.length === 0,
  )?.work.id;

  const snap: DesktopSnapshot = {
    ...baseSnap,
    sessions: [
      layer1Chief,
      layer2Orch,
      layer2Worker,
      ...layer3Ephemerals,
      layer4HumanActive,
      layer4HumanArchived,
      scratchWorkSession,
    ],
    workByNode: {
      ...baseSnap.workByNode,
      local: {
        ...localWork,
        bridge: {
          ...localWork.bridge!,
          sessionBindings: {
            [layer2Orch.id]: "wrk_review_ipc",
            [layer2Worker.id]: "wrk_review_ipc",
            ...(unmountedWorkId ? { [scratchWorkSession.id]: unmountedWorkId } : {}),
          },
        },
      },
    },
    chiefByNode: { local: makeChiefNode() },
  };

  // Pure visibility predicate checks
  const byId = new Map(snap.sessions.map((s) => [s.id, s]));
  const bindingsMap = buildWorkBindingsByHostMap(snap.workByNode);
  assert.equal(isChiefBackingSessionItem(layer1Chief), true);
  assert.equal(isSidebarSessionVisible(layer1Chief, byId, bindingsMap), false);
  assert.equal(isSidebarSessionVisible(layer2Orch, byId, bindingsMap), true);
  assert.equal(isSidebarSessionVisible(layer2Worker, byId, bindingsMap), true);
  for (const exp of layer3Ephemerals) {
    assert.equal(isSidebarSessionVisible(exp, byId, bindingsMap), false);
  }
  assert.equal(isSidebarSessionVisible(layer4HumanActive, byId, bindingsMap), true);
  // Cold-start hydration check (bindingsMap empty): Layer 3 & Layer 2 delegatedByChief do NOT flash into 独立对话
  assert.equal(isSidebarSessionVisible(layer3Ephemerals[0]!, byId, new Map()), false);
  assert.deepEqual(
    filterTopLevelArchivedSessions([layer1Chief, layer4HumanArchived]).entries.map((s) => s.id),
    ["ses-l4-human-archived"],
  );

  const bridge = createMockBridge("normal");

  // Sidebar ('按项目') rendering
  const sidebarHtml = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(
        MetisBridgeContext.Provider,
        { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
        React.createElement(Sidebar, {
          snapshot: snap,
          canvasMode: "chief",
          onSelectTab: () => {},
          onSelectSession: () => {},
          onArchiveToggle: () => {},
          onCreateSession: () => {},
          onOpenSettings: () => {},
        }),
      ),
    ),
  );
  assert.equal(sidebarHtml.includes("L1_CHIEF_SECRET"), false, "Layer 1 must never render in Sidebar");
  assert.equal(sidebarHtml.includes("L3_EPHEMERAL_SCOUT_1"), false, "Layer 3 must never render in Sidebar");
  assert.equal(sidebarHtml.includes("L3_EPHEMERAL_SCOUT_9"), false, "Layer 3 must never render in Sidebar");
  assert.equal(sidebarHtml.includes("data-workspace-id=\"ws-ghost-chief\""), false);
  assert.ok(sidebarHtml.includes("L2_BOUND_ORCHESTRATOR"), "Layer 2 bound orchestrator must render under Work");
  assert.ok(sidebarHtml.includes("L4_HUMAN_INDEPENDENT"), "Layer 4 human session must render in 独立对话");
  // No ghost 📁 scratch workspace node synthesized
  assert.equal(sidebarHtml.includes('data-testid="sidebar-ws-works-scratch"'), false);

  // ArchiveView excludes Layer 1 and Layer 3 while keeping Layer 4 archived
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
  assert.equal(archiveHtml.includes("L1_CHIEF_SECRET"), false);
  assert.equal(archiveHtml.includes("L3_EPHEMERAL_SCOUT_10"), false);
  assert.ok(archiveHtml.includes("L4_HUMAN_ARCHIVED"));

  // CommandPalette excludes Layer 1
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
  assert.equal(paletteHtml.includes("L1_CHIEF_SECRET"), false);

  // WorkItemHomeView deduplicates attached child ses-l2-worker from top-level bound cards & excludes chief/delegatedByChief from unbound dropdown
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
  assert.ok(workHomeHtml.includes("L2_BOUND_ORCHESTRATOR"));
  // L2_INHERITED_WORKER appears nested under L2_BOUND_ORCHESTRATOR, NOT as a duplicate top-level bound-session card
  const workerMatches = workHomeHtml.match(/L2_INHERITED_WORKER/g) ?? [];
  assert.equal(workerMatches.length, 1, "attached worker must not duplicate as top-level bound session card");
  assert.equal(workHomeHtml.includes("L1_CHIEF_SECRET"), false);
  assert.equal(workHomeHtml.includes("L3_EPHEMERAL_SCOUT_1"), false);

  // WorkLedgerView excludes chief & delegatedByChief from unbound session selector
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
  assert.equal(ledgerHtml.includes("L1_CHIEF_SECRET"), false);
  assert.equal(ledgerHtml.includes("L3_EPHEMERAL_SCOUT_1"), false);

  // Reviewer P1-2 regression: workspace with 0 mounted Works must NOT duplicate a session claimed by an unmounted Work or another workspace's Work
  const repoBClaimedSession: SessionItem = {
    ...baseSession,
    id: "ses-repo-b-claimed-by-metis-work",
    title: "REPO_B_CLAIMED_ONCE",
    hostId: "local",
    project: "repo-b",
    cwd: "/home/u/project/repo-b",
    delegatedByChief: true,
    archived: false,
    isDraft: false,
    status: "running",
  };
  const snapWithRepoB: DesktopSnapshot = {
    ...snap,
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
        { value: { bridge, snapshot: snapWithRepoB, theme: "dark", setTheme: () => {} } },
        React.createElement(Sidebar, {
          snapshot: snapWithRepoB,
          canvasMode: "chief",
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
    "claimed session whose cwd workspace has 0 mounted Works must render ONLY once under its owning Work (not duplicated in repo-b flat list)",
  );
});

test("Work 5 (Stream C.3): ChiefDelegationCard anti-regression guard & MetisChiefSurface dynamic chip tones and idle filtering", () => {
  // Pure status helper checks
  assert.equal(isDelegationActiveStatus("running"), true);
  assert.equal(isDelegationActiveStatus("waiting_permission"), true);
  assert.equal(isDelegationActiveStatus("waiting_question"), true);
  assert.equal(isDelegationActiveStatus("idle"), false);
  assert.equal(isDelegationActiveStatus("completed"), false);
  assert.equal(isDelegationTerminalStatus("completed"), true);
  assert.equal(isDelegationTerminalStatus("cancelled"), true);
  assert.equal(isDelegationTerminalStatus("idle"), false);
  assert.equal(statusToneForString("waiting_permission"), "approval");
  assert.equal(statusToneForString("waiting_question"), "approval");
  assert.equal(statusToneForString("cancelled"), "idle");
  assert.equal(statusToneForString("running"), "working");

  const snap = buildFixtureSnapshot("normal");
  const bridge = createMockBridge("normal");
  const completedCardMsg: ChiefMessageDto = {
    id: "cmsg-done-1",
    seq: 1,
    threadId: "main",
    kind: "delegation_card",
    role: "system",
    contentMd: "历史探路 · metis — 已完成",
    blocks: [],
    meta: {
      childSessionId: "child-done-1",
      roleId: "explorer",
      roleName: "探索调研员",
      title: "历史探路",
      workspace: "metis",
      status: "completed",
      turnEpoch: 1,
    },
    createdAt: "2026-12-25T00:00:00.000Z",
  };

  // Stale liveDelegation.status="idle" from an older server MUST NOT overwrite persisted "completed" -> "已就绪"!
  const cardHtml = renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
      React.createElement(ChiefDelegationCard, {
        msg: completedCardMsg,
        nodeId: "local",
        snapshot: snap,
        activeDelegations: [
          {
            childSessionId: "child-done-1",
            roleId: "explorer",
            title: "历史探路",
            status: "idle",
          },
        ],
        onOpenSession: () => {},
      }),
    ),
  );
  assert.ok(cardHtml.includes("已完成"), "persisted completed status must remain 已完成");
  assert.equal(cardHtml.includes("已就绪"), false, "stale idle liveDelegation must never overwrite completed");
  assert.ok(cardHtml.includes("查看过程"), "Layer 3 card must retain 查看过程 drill-down");

  // waiting_permission card renders 待审批 + approval tone
  const permCardHtml = renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
      React.createElement(ChiefDelegationCard, {
        msg: {
          ...completedCardMsg,
          id: "cmsg-perm-1",
          meta: {
            ...completedCardMsg.meta,
            childSessionId: "child-perm-1",
            status: "waiting_permission",
          },
        },
        nodeId: "local",
        snapshot: snap,
        activeDelegations: [],
        onOpenSession: () => {},
      }),
    ),
  );
  assert.ok(permCardHtml.includes("待审批"));
  assert.ok(permCardHtml.includes("tone-approval"));

  // MetisChiefSurface strips stale idle/completed delegations & applies dynamic tone-approval vs tone-working is-pulsing
  const chiefSnap: DesktopSnapshot = {
    ...snap,
    chiefByNode: {
      local: makeChiefNode({
        messages: [
          {
            id: "cmsg-seed-1",
            seq: 1,
            threadId: "main",
            kind: "user",
            role: "user",
            contentMd: "检查当前委派状态",
            blocks: [],
            meta: {},
            createdAt: "2026-12-25T07:59:00.000Z",
          },
        ],
        activeDelegations: [
          {
            childSessionId: "child-stale-idle",
            roleId: "explorer",
            title: "STALE_IDLE_SHOULD_HIDE",
            status: "idle",
          },
          {
            childSessionId: "child-running-1",
            roleId: "orchestrator",
            title: "LIVE_RUNNING_TASK",
            workspace: "metis",
            status: "running",
          },
          {
            childSessionId: "child-waiting-1",
            roleId: "worker",
            title: "LIVE_APPROVAL_TASK",
            workspace: "metis",
            status: "waiting_permission",
          },
        ],
      }),
    },
  };
  const surfaceHtml = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(
        MetisBridgeContext.Provider,
        { value: { bridge, snapshot: chiefSnap, theme: "dark", setTheme: () => {} } },
        React.createElement(MetisChiefSurface, {
          nodeId: "local",
          presentation: "stage",
          snapshot: chiefSnap,
          onOpenSession: () => {},
          onOpenWork: () => {},
          onOpenWorkLedger: () => {},
          onCloseDrawer: () => {},
        }),
      ),
    ),
  );
  assert.equal(surfaceHtml.includes("STALE_IDLE_SHOULD_HIDE"), false);
  assert.ok(surfaceHtml.includes("LIVE_RUNNING_TASK"));
  assert.ok(surfaceHtml.includes("LIVE_APPROVAL_TASK"));
  assert.ok(surfaceHtml.includes("chief-card-dot tone-working is-pulsing"));
  assert.ok(surfaceHtml.includes("chief-card-dot tone-approval\""));
});

test("Work 5 (Stream B.3 + A.2): electron-bridge writes 0ms optimistic sessionBindings on Chief delegation_card, refreshes loadWorkBridge, and blocks Chief upsertMissingSessionFromSummary", async () => {
  let streamListener: ((batch: unknown) => void) | undefined;
  let resolveChiefPoll: ((res: unknown) => void) | undefined;
  let resolveDeferredBridgeRefresh: (() => void) | undefined;
  let deferNextWorkBridge = false;
  let loadWorkBridgeCalls = 0;

  const baseBridgeSnap = buildFixtureSnapshot("normal");
  const initialWorkBridge = baseBridgeSnap.workByNode!.local!.bridge!;

  const api: ElectronDesktopApi = {
    config: {
      get: async () => ({
        ok: true,
        data: {
          deviceId: "dev-w5",
          publicKeyPem: "pk-w5",
          enableLocalPrivate: true,
        },
      }),
      update: async () => ({ ok: true, data: {} }),
    },
    workbench: {
      snapshot: async () => ({
        ok: true,
        data: {
          deviceId: "dev-w5",
          publicKeyPem: "pk-w5",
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
            { id: "ws-chief", title: "chief", path: "/home/u/.metis/work/chief" },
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
        if (sessionId === "acp-agy-chief-leaked-direct") {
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
                cwd: "/home/u/.metis/work/chief",
                origin: "chief",
                roleId: "chief",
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
      bridge: async () => {
        loadWorkBridgeCalls += 1;
        if (deferNextWorkBridge) {
          deferNextWorkBridge = false;
          await new Promise<void>((resolve) => {
            resolveDeferredBridgeRefresh = resolve;
          });
          return {
            ok: true,
            data: {
              ...initialWorkBridge,
              sessionBindings: {
                ...initialWorkBridge.sessionBindings,
                "acp-agy-work5-child": "wrk_review_ipc",
              },
            },
          };
        }
        return {
          ok: true,
          data: {
            ...initialWorkBridge,
            sessionBindings: {
              ...initialWorkBridge.sessionBindings,
            },
          },
        };
      },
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
    chief: {
      state: async () => ({
        ok: true,
        data: {
          ok: true,
          supported: true,
          thread: makeChiefNode().thread!,
          status: "idle",
          activeDelegations: [],
          pendingAttentionCount: 0,
          latestSeq: 0,
          queuedMessages: [],
          recentRollovers: [],
        },
      }),
      timeline: async () => ({
        ok: true,
        data: {
          ok: true,
          supported: true,
          threadId: "main",
          messages: [],
          hasMoreBefore: false,
          latestSeq: 0,
          status: "idle",
          liveTurn: null,
        },
      }),
      events: async () =>
        await new Promise((resolve) => {
          resolveChiefPoll = resolve;
        }),
    },
  } as unknown as ElectronDesktopApi;

  const bridge = createElectronBridge(api, { longPollWaitMs: 50 });
  try {
    await new Promise((r) => setTimeout(r, 30));
    await bridge.loadWorkBridge?.("local");
    const callsBeforeEvent = loadWorkBridgeCalls;

    await bridge.loadChiefState?.("local");
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(resolveChiefPoll, "expected active chief events poll");

    // Push a Chief delegation_card carrying workId -> must 0ms-optimistically update sessionBindings & refresh bridge
    const snapBefore = await bridge.getSnapshot();
    const prevBindingsRef = snapBefore.workByNode?.local?.bridge?.sessionBindings;
    assert.equal(prevBindingsRef?.["acp-agy-work5-child"], undefined);

    // Defer the subsequent work.bridge() network fetch so we prove the 0ms optimistic update
    // happens BEFORE the authoritative bridge response returns.
    deferNextWorkBridge = true;
    const resolvePoll = resolveChiefPoll!;
    resolveChiefPoll = undefined;
    resolvePoll({
      ok: true,
      data: {
        ok: true,
        events: [
          {
            eventSeq: 1,
            kind: "message_appended",
            timestamp: "2026-12-25T08:00:00.000Z",
            message: {
              id: "cmsg-w5-1",
              seq: 1,
              threadId: "main",
              kind: "delegation_card",
              role: "system",
              contentMd: "主控实施 · metis — 执行中",
              blocks: [],
              meta: {
                childSessionId: "acp-agy-work5-child",
                roleId: "orchestrator",
                title: "主控实施",
                workspace: "metis",
                workId: "wrk_review_ipc",
                status: "running",
                turnEpoch: 1,
              },
              createdAt: "2026-12-25T08:00:00.000Z",
            },
          },
        ],
        latestEventSeq: 1,
        latestMessageSeq: 1,
        status: "idle",
      },
    });
    await new Promise((r) => setTimeout(r, 20));

    // Before work.bridge() resolves, optimistic sessionBindings must ALREADY be present!
    const snapAfter = await bridge.getSnapshot();
    assert.equal(
      snapAfter.workByNode?.local?.bridge?.sessionBindings["acp-agy-work5-child"],
      "wrk_review_ipc",
      "optimistic sessionBindings must bind childSessionId -> workId at 0ms before loadWorkBridge resolves",
    );
    assert.notEqual(
      snapAfter.workByNode?.local?.bridge?.sessionBindings,
      prevBindingsRef,
      "optimistic sessionBindings update must be immutable",
    );
    assert.ok(
      loadWorkBridgeCalls > callsBeforeEvent,
      "delegation_card event must trigger loadWorkBridge refresh",
    );

    // Reviewer P2-4 regression: a 2nd optimistic delegation_card arriving while the 1st loadWorkBridge
    // is still in-flight (cooldown active) must survive when the stale 1st loadWorkBridge resolves!
    const resolvePoll2 = resolveChiefPoll;
    assert.ok(resolvePoll2, "expected 2nd chief events poll to be armed");
    resolveChiefPoll = undefined;
    resolvePoll2!({
      ok: true,
      data: {
        ok: true,
        events: [
          {
            eventSeq: 2,
            kind: "message_appended",
            timestamp: "2026-12-25T08:00:00.100Z",
            message: {
              id: "cmsg-w5-2",
              seq: 2,
              threadId: "main",
              kind: "delegation_card",
              role: "system",
              contentMd: "子任务2 · metis — 执行中",
              blocks: [],
              meta: {
                childSessionId: "acp-agy-work5-child-2",
                roleId: "worker",
                title: "子任务2",
                workspace: "metis",
                workId: "wrk_review_ipc",
                status: "running",
                turnEpoch: 1,
              },
              createdAt: "2026-12-25T08:00:00.100Z",
            },
          },
        ],
        latestEventSeq: 2,
        latestMessageSeq: 2,
        status: "idle",
      },
    });
    await new Promise((r) => setTimeout(r, 20));

    // Resolve the stale 1st work.bridge() response (which knows child-1 but NOT child-2)
    resolveDeferredBridgeRefresh?.();
    await new Promise((r) => setTimeout(r, 15));
    const snapAfterAuthoritative = await bridge.getSnapshot();
    assert.equal(
      snapAfterAuthoritative.workByNode?.local?.bridge?.sessionBindings["acp-agy-work5-child"],
      "wrk_review_ipc",
    );
    assert.equal(
      snapAfterAuthoritative.workByNode?.local?.bridge?.sessionBindings["acp-agy-work5-child-2"],
      "wrk_review_ipc",
      "stale in-flight loadWorkBridge must NOT clobber newer optimistic sessionBindings hint",
    );

    // Attempting to select/hydrate a Chief backing session must NEVER upsert it into state.sessions
    await bridge.selectSession("acp-agy-chief-leaked-direct");
    await new Promise((r) => setTimeout(r, 20));
    const snapAfterChiefSelect = await bridge.getSnapshot();
    assert.equal(
      snapAfterChiefSelect.sessions.some(
        (s) => s.id === "acp-agy-chief-leaked-direct",
      ),
      false,
      "upsertMissingSessionFromSummary must reject Chief backing sessions",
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
            deviceId: "dev-w5",
            publicKeyPem: "pk-w5",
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
    resolveDeferredBridgeRefresh?.();
    resolveChiefPoll?.({
      ok: true,
      data: {
        ok: true,
        events: [],
        latestEventSeq: 1,
        latestMessageSeq: 1,
        status: "idle",
      },
    });
    await new Promise((r) => setTimeout(r, 10));
  }
});
