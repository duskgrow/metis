import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type {
  HostMcpCatalogResponse,
  HostMcpServerSummary,
  HostRuntimeCapabilities,
} from "@metis/protocol/runtime";
import type { ElectronDesktopApi } from "../renderer/bridge/electron-ipc-types.ts";
import type {
  DesktopSnapshot,
  ExternalEngineInfo,
  HostNode,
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
  canAttachAdditionalDirectories,
  formatDirBasename,
  normalizeAdditionalDirectories,
  shouldShowEngineMcpSection,
} = await import("../renderer/components/mcp-dirs-utils.ts");
const { ExternalEnginesSection } = await import(
  "../renderer/components/ExternalEnginesSection.tsx"
);
const { ThreadHeader } = await import(
  "../renderer/components/ThreadHeader.tsx"
);
const { FloatingComposer } = await import(
  "../renderer/components/FloatingComposer.tsx"
);
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { cloneDesktopSnapshotShallow } = await import(
  "../renderer/bridge/snapshot-clone.ts"
);
const { createElectronProviderActions } = await import(
  "../renderer/bridge/electron-provider-actions.ts"
);
const { createElectronSessionActions } = await import(
  "../renderer/bridge/electron-session-actions.ts"
);
const { createElectronExtraActions } = await import(
  "../renderer/bridge/electron-actions.ts"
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

function makeCaps(
  overrides: Partial<HostRuntimeCapabilities> = {},
): HostRuntimeCapabilities {
  return {
    supportsQueue: false,
    supportsSteer: false,
    supportsFork: false,
    supportsDelete: true,
    supportsResume: true,
    supportsQuestions: false,
    supportsPermissionModes: true,
    supportsTurnDiff: false,
    supportsSubagentCancel: true,
    supportsCompact: false,
    ...overrides,
  };
}

function makeSession(overrides: Partial<SessionItem> = {}): SessionItem {
  return {
    id: "acp-agy-1",
    title: "测试会话",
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
    telemetry: {
      hostName: "local-mac",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: "",
    },
    ...overrides,
  };
}

function makeEngine(
  overrides: Partial<ExternalEngineInfo> = {},
): ExternalEngineInfo {
  return {
    id: "agy",
    displayName: "Antigravity (agy)",
    builtin: true,
    enabled: true,
    command: "agy",
    args: ["acp"],
    status: "ready",
    capabilities: {
      supportsStdioMcp: true,
      supportsHttpMcp: false,
      supportsAdditionalDirectories: true,
    },
    maxMcpSchemaBytes: 12 * 1024,
    defaultMcpServerNames: [],
    ...overrides,
  };
}

function makeStubBridge(overrides: Partial<RendererBridge> = {}): RendererBridge {
  return {
    listExternalEngines: async () => ({
      ok: true,
      engines: [],
      hasEnabled: false,
    }),
    getMcpCatalog: async () => ({
      ok: true,
      catalog: { servers: [], engines: {} },
    }),
    setEngineMcpDefaults: async (_nodeId, engineId, serverNames) => ({
      ok: true,
      response: { ok: true, engineId, serverNames },
    }),
    selectSession: async () => {},
    ...overrides,
  } as unknown as RendererBridge;
}

// ---------------------------------------------------------------------------
// 1. Pure helpers: mcp-dirs-utils
// ---------------------------------------------------------------------------

test("mcp-dirs-utils: normalizeAdditionalDirectories trims, deduplicates, and excludes primaryCwd", () => {
  assert.deepEqual(
    normalizeAdditionalDirectories(
      [
        " /work/docs ",
        "",
        "   ",
        "/work/metis/",
        "/work/docs/",
        "/work/shared",
        "/work/shared",
      ],
      "/work/metis",
    ),
    ["/work/docs", "/work/shared"],
  );

  // Windows path case/slash normalization
  assert.deepEqual(
    normalizeAdditionalDirectories(
      ["C:\\Repo\\Main\\", "c:/repo/docs", "C:\\Repo\\Docs\\"],
      "c:/repo/main",
    ),
    ["c:/repo/docs"],
  );

  assert.equal(formatDirBasename("/work/shared/design-docs/"), "design-docs");
  assert.equal(formatDirBasename("C:\\Users\\dev\\libs"), "libs");
});

test("mcp-dirs-utils: canAttachAdditionalDirectories gates on Draft + capability + online", () => {
  const draft = makeSession({ id: "draft:local:metis", isDraft: true });
  const live = makeSession({ id: "acp-agy-1", isDraft: false });
  const subagentDraft = makeSession({
    id: "draft:local:sub",
    isDraft: true,
    origin: "subagent",
  });

  assert.equal(
    canAttachAdditionalDirectories(
      draft,
      { supportsAdditionalDirectories: true },
      true,
    ),
    true,
  );
  assert.equal(
    canAttachAdditionalDirectories(
      draft,
      { supportsAdditionalDirectories: false },
      true,
    ),
    false,
  );
  assert.equal(
    canAttachAdditionalDirectories(
      draft,
      { supportsAdditionalDirectories: true },
      false,
    ),
    false,
  );
  assert.equal(
    canAttachAdditionalDirectories(
      live,
      { supportsAdditionalDirectories: true },
      true,
    ),
    false,
  );
  assert.equal(
    canAttachAdditionalDirectories(
      subagentDraft,
      { supportsAdditionalDirectories: true },
      true,
    ),
    false,
  );
});

test("mcp-dirs-utils: shouldShowEngineMcpSection gates on servers > 0 and stdio/http capability", () => {
  const servers: HostMcpServerSummary[] = [
    { name: "fs", transport: "stdio", estimatedSchemaBytes: 2048 },
  ];
  assert.equal(shouldShowEngineMcpSection([], { supportsStdioMcp: true }), false);
  assert.equal(
    shouldShowEngineMcpSection(servers, {
      supportsStdioMcp: false,
      supportsHttpMcp: false,
    }),
    false,
  );
  assert.equal(shouldShowEngineMcpSection(servers, undefined), false);
  assert.equal(
    shouldShowEngineMcpSection(servers, { supportsStdioMcp: true }),
    true,
  );
  assert.equal(
    shouldShowEngineMcpSection(servers, { supportsHttpMcp: true }),
    true,
  );
});

// ---------------------------------------------------------------------------
// 2. ExternalEnginesSection MCP Checklist + 12KB Budget Meter
// ---------------------------------------------------------------------------

function renderExternalEngines(
  engine: ExternalEngineInfo,
  catalog: HostMcpCatalogResponse,
): string {
  const snap = buildInitialLiveSnapshot();
  snap.hosts = [makeHost("local", "local-mac")];
  snap.externalEnginesByNode = { local: [engine] };
  snap.mcpCatalogByNode = { local: catalog };

  return renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      {
        value: {
          bridge: makeStubBridge(),
          snapshot: snap,
          theme: "dark",
          setTheme: () => {},
        },
      },
      React.createElement(ExternalEnginesSection, {
        nodeId: "local",
        focusEngineId: engine.id,
      }),
    ),
  );
}

test("ExternalEnginesSection: hides MCP section when unsupported or 0 servers", () => {
  const unsupportedEngine = makeEngine({
    capabilities: { supportsStdioMcp: false, supportsHttpMcp: false },
  });
  const htmlUnsupported = renderExternalEngines(unsupportedEngine, {
    servers: [{ name: "fs", transport: "stdio", estimatedSchemaBytes: 2048 }],
    engines: {},
  });
  assert.doesNotMatch(htmlUnsupported, /engine-mcp-section-agy/);

  const supportedEngine = makeEngine();
  const htmlEmpty = renderExternalEngines(supportedEngine, {
    servers: [],
    engines: { "acp:agy": { maxMcpSchemaBytes: 12288, defaultServerNames: [] } },
  });
  assert.doesNotMatch(htmlEmpty, /engine-mcp-section-agy/);
});

test("ExternalEnginesSection: renders ok / warning / exceeded budget states, disabled unsupported transport, 未知大小, and wouldExceed guard", () => {
  const servers: HostMcpServerSummary[] = [
    { name: "fs", transport: "stdio", estimatedSchemaBytes: 4096 }, // 4.0 KB
    { name: "git", transport: "stdio", estimatedSchemaBytes: 6144 }, // 6.0 KB
    { name: "huge", transport: "stdio", estimatedSchemaBytes: 4096 }, // 4.0 KB
    { name: "docs-http", transport: "http", estimatedSchemaBytes: 1024 },
    { name: "mystery", transport: "stdio" }, // undefined -> 未知大小
  ];

  // A. ok (<80%: 4.0 / 12.0 KB)
  const htmlOk = renderExternalEngines(makeEngine(), {
    servers,
    engines: {
      "acp:agy": {
        maxMcpSchemaBytes: 12 * 1024,
        defaultServerNames: ["fs"],
      },
    },
  });
  assert.match(htmlOk, /engine-mcp-section-agy/);
  assert.match(htmlOk, /附加 MCP 工具（已选 1\/5）/);
  assert.match(htmlOk, /data-budget-level="ok"/);
  assert.match(htmlOk, /~4\.0 KB \/ 12\.0 KB/);
  assert.match(htmlOk, /当前引擎不支持 http MCP/);
  assert.match(htmlOk, /data-testid="engine-mcp-size-agy-mystery"[^>]*>未知大小/);
  // http row checkbox must be disabled
  assert.match(
    htmlOk,
    /engine-mcp-row-agy-docs-http[\s\S]*?<input[^>]*disabled=""/,
  );

  // B. warning (80%–100%: 10.0 / 12.0 KB) + wouldExceedMcpBudget guard on unchecked `huge` (+4KB -> 14KB > 12KB)
  const htmlWarn = renderExternalEngines(makeEngine(), {
    servers,
    engines: {
      "acp:agy": {
        maxMcpSchemaBytes: 12 * 1024,
        defaultServerNames: ["fs", "git"],
      },
    },
  });
  assert.match(htmlWarn, /data-budget-level="warning"/);
  assert.match(htmlWarn, /~10\.0 KB \/ 12\.0 KB/);
  assert.match(htmlWarn, /engine-mcp-warn-agy-huge/);
  assert.match(htmlWarn, /勾选将超出 12\.0 KB/);
  // unchecked `huge` row checkbox must be disabled because checking would exceed budget
  assert.match(
    htmlWarn,
    /engine-mcp-row-agy-huge[\s\S]*?<input[^>]*disabled=""/,
  );

  // C. exceeded (>100%: 14.0 / 12.0 KB)
  const htmlExceeded = renderExternalEngines(makeEngine(), {
    servers,
    engines: {
      "acp:agy": {
        maxMcpSchemaBytes: 12 * 1024,
        defaultServerNames: ["fs", "git", "huge"],
      },
    },
  });
  assert.match(htmlExceeded, /data-budget-level="exceeded"/);
  assert.match(htmlExceeded, /engine-mcp-exceeded-agy/);
  assert.match(htmlExceeded, /超出 2\.0 KB，请取消部分服务（避免 -32602）/);

  // D. Host-disabled server (`enabled: false`): disabled when unchecked, uncheckable if previously selected
  const serversWithDisabled: HostMcpServerSummary[] = [
    ...servers,
    { name: "off-unchecked", transport: "stdio", enabled: false, estimatedSchemaBytes: 1024 },
    { name: "off-checked", transport: "stdio", enabled: false, estimatedSchemaBytes: 1024 },
  ];
  const htmlDisabled = renderExternalEngines(makeEngine(), {
    servers: serversWithDisabled,
    engines: {
      "acp:agy": {
        maxMcpSchemaBytes: 12 * 1024,
        defaultServerNames: ["off-checked"],
      },
    },
  });
  assert.match(htmlDisabled, /engine-mcp-disabled-agy-off-unchecked/);
  assert.match(htmlDisabled, /已在主机禁用/);
  assert.match(
    htmlDisabled,
    /engine-mcp-row-agy-off-unchecked[\s\S]*?<input[^>]*disabled=""/,
  );
  // Already-checked disabled row stays enabled so user can uncheck it
  assert.doesNotMatch(
    htmlDisabled,
    /engine-mcp-row-agy-off-checked[\s\S]*?<input[^>]*disabled=""/,
  );
});

// ---------------------------------------------------------------------------
// 3. ThreadHeader +<N> pill & FloatingComposer zero resting chrome / chips
// ---------------------------------------------------------------------------

function renderThreadHeader(session: SessionItem): string {
  const snap = buildInitialLiveSnapshot();
  snap.hosts = [makeHost("local", "local-mac")];
  snap.sessions = session.isDraft ? [] : [session];
  snap.draftSession = session.isDraft ? session : null;

  return renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      {
        value: {
          bridge: makeStubBridge(),
          snapshot: snap,
          theme: "dark",
          setTheme: () => {},
        },
      },
      React.createElement(
        KeyboardProvider,
        null,
        React.createElement(ThreadHeader, {
          session,
          hosts: snap.hosts,
          sidebarOpen: true,
          density: "standard",
          onChangeDensity: () => {},
          onRenameSession: () => {},
          onArchiveToggle: () => {},
        }),
      ),
    ),
  );
}

test("ThreadHeader: hides +N badge when 0 dirs or Draft, renders +N pill with tooltip when >0 dirs", () => {
  const noDirsHtml = renderThreadHeader(makeSession({ additionalDirectories: [] }));
  assert.doesNotMatch(noDirsHtml, /thread-extra-dirs-pill/);

  const draftWithDirsHtml = renderThreadHeader(
    makeSession({
      id: "draft:local:metis",
      isDraft: true,
      draftAdditionalDirectories: ["/work/docs"],
      additionalDirectories: ["/work/docs"],
    }),
  );
  assert.doesNotMatch(draftWithDirsHtml, /thread-extra-dirs-pill/);

  // Git repo session with 2 additional dirs
  const gitDirsHtml = renderThreadHeader(
    makeSession({
      branch: "main",
      additionalDirectories: ["/work/docs", "/work/shared"],
    }),
  );
  assert.match(gitDirsHtml, /data-testid="thread-extra-dirs-pill"/);
  assert.match(gitDirsHtml, /\+2<\/button>/);
  assert.match(gitDirsHtml, /\/work\/docs/);
  assert.match(gitDirsHtml, /\/work\/shared/);

  // Plain non-Git workspace session with 1 additional dir
  const plainDirsHtml = renderThreadHeader(
    makeSession({
      branch: "",
      additionalDirectories: ["/work/notes"],
    }),
  );
  assert.match(plainDirsHtml, /data-testid="thread-extra-dirs-pill"/);
  assert.match(plainDirsHtml, /\+1<\/button>/);
  assert.match(plainDirsHtml, /\/work\/notes/);
});

test("FloatingComposer: zero resting chrome when 0 dirs, renders directory chips when draftAdditionalDirectories populated", () => {
  const emptyDraft = makeSession({
    id: "draft:local:metis",
    isDraft: true,
    capabilities: makeCaps({ supportsAdditionalDirectories: true }),
  });
  const emptyHtml = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(FloatingComposer, {
        session: emptyDraft,
        disabled: false,
        onSend: () => {},
        onStop: () => {},
      }),
    ),
  );
  assert.doesNotMatch(emptyHtml, /composer-tray/);
  assert.doesNotMatch(emptyHtml, /composer-dir-chip/);

  const populatedDraft = makeSession({
    id: "draft:local:metis",
    isDraft: true,
    draftAdditionalDirectories: ["/work/design-docs", "/work/shared-ui"],
    capabilities: makeCaps({ supportsAdditionalDirectories: true }),
  });
  const chipsHtml = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(FloatingComposer, {
        session: populatedDraft,
        disabled: false,
        onSend: () => {},
        onStop: () => {},
        onRemoveAdditionalDirectory: () => {},
      }),
    ),
  );
  assert.match(chipsHtml, /composer-tray/);
  assert.match(chipsHtml, /data-testid="composer-dir-chip"/);
  assert.match(chipsHtml, /design-docs/);
  assert.match(chipsHtml, /shared-ui/);
  assert.match(chipsHtml, /\/work\/design-docs/);
});

// ---------------------------------------------------------------------------
// 4. snapshot-clone deep cloning of M6 fields
// ---------------------------------------------------------------------------

test("snapshot-clone: deep-clones mcpCatalogByNode, engine.defaultMcpServerNames, additionalDirectories, draftAdditionalDirectories, mcpServerNames", () => {
  const state = buildInitialLiveSnapshot();
  state.mcpCatalogByNode = {
    local: {
      servers: [
        { name: "fs", transport: "stdio", estimatedSchemaBytes: 2048 },
      ],
      engines: {
        "acp:agy": {
          maxMcpSchemaBytes: 12288,
          defaultServerNames: ["fs"],
        },
      },
    },
  };
  state.externalEnginesByNode = {
    local: [makeEngine({ defaultMcpServerNames: ["fs"] })],
  };
  state.sessions = [
    makeSession({
      additionalDirectories: ["/work/docs"],
      mcpServerNames: ["fs"],
    }),
  ];
  state.draftSession = makeSession({
    id: "draft:local:metis",
    isDraft: true,
    draftAdditionalDirectories: ["/work/shared"],
  });

  const cloned = cloneDesktopSnapshotShallow(state);

  // Mutate source state after cloning
  (state.mcpCatalogByNode.local!.servers as HostMcpServerSummary[]).push({
    name: "mutated",
    transport: "http",
  });
  (
    state.mcpCatalogByNode.local!.engines["acp:agy"]!
      .defaultServerNames as string[]
  ).push("mutated");
  (state.externalEnginesByNode.local![0]!.defaultMcpServerNames as string[]).push(
    "mutated",
  );
  (state.sessions[0]!.additionalDirectories as string[]).push("/mutated");
  (state.sessions[0]!.mcpServerNames as string[]).push("mutated");
  (state.draftSession!.draftAdditionalDirectories as string[]).push("/mutated");

  assert.equal(cloned.mcpCatalogByNode.local?.servers.length, 1);
  assert.deepEqual(
    cloned.mcpCatalogByNode.local?.engines["acp:agy"]?.defaultServerNames,
    ["fs"],
  );
  assert.deepEqual(
    cloned.externalEnginesByNode.local?.[0]?.defaultMcpServerNames,
    ["fs"],
  );
  assert.deepEqual(cloned.sessions[0]?.additionalDirectories, ["/work/docs"]);
  assert.deepEqual(cloned.sessions[0]?.mcpServerNames, ["fs"]);
  assert.deepEqual(cloned.draftSession?.draftAdditionalDirectories, [
    "/work/shared",
  ]);
});

// ---------------------------------------------------------------------------
// 5. Bridge plumbing: MCP defaults sync + Draft additionalDirectories lifecycle
// ---------------------------------------------------------------------------

test("bridge plumbing: getMcpCatalog/setEngineMcpDefaults sync state and Draft additionalDirectories gate on capability & clear on engine/cwd switch", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost("local", "local-mac")];
  state.externalEnginesByNode = {
    local: [
      makeEngine({
        id: "agy",
        capabilities: {
          supportsStdioMcp: true,
          supportsHttpMcp: false,
          supportsAdditionalDirectories: true,
        },
        defaultMcpServerNames: [],
      }),
      makeEngine({
        id: "opencode",
        displayName: "OpenCode",
        capabilities: {
          supportsStdioMcp: true,
          supportsHttpMcp: true,
          supportsAdditionalDirectories: false,
        },
        defaultMcpServerNames: [],
      }),
    ],
  };

  const createSessionCalls: Array<Record<string, unknown>> = [];
  const api: ElectronDesktopApi = {
    runtime: {
      engines: async () => ({ ok: true, data: { engines: [] } }),
      mcpCatalog: async () => ({
        ok: true,
        data: {
          servers: [
            { name: "fs", transport: "stdio", estimatedSchemaBytes: 4096 },
          ],
          engines: {
            "acp:agy": {
              maxMcpSchemaBytes: 12288,
              defaultServerNames: ["fs"],
            },
          },
        },
      }),
      setEngineMcpDefaults: async (req) => ({
        ok: true,
        data: {
          ok: true,
          engineId: req.engineId,
          serverNames: req.serverNames,
          totalEstimatedBytes: req.serverNames.length * 4096,
          maxMcpSchemaBytes: 12288,
        },
      }),
      sessionEvents: async () => ({
        ok: true,
        data: {
          sessionId: "",
          events: [],
          lastSeq: 0,
          hasMore: false,
          truncated: false,
        },
      }),
    },
    sessions: {
      list: async () => ({ ok: true, data: [] }),
      create: async (req) => {
        createSessionCalls.push(req as unknown as Record<string, unknown>);
        return {
          ok: true,
          data: {
            ok: true,
            sessionId: "acp-agy-created",
            session: {
              sessionId: "acp-agy-created",
              engineId: "acp:agy",
              protocol: "acp",
              cwd: req.cwd ?? "/work/metis",
              state: "idle",
              archived: false,
              additionalDirectories: req.additionalDirectories,
              mcpServerNames: ["fs"],
              capabilities: makeCaps({ supportsAdditionalDirectories: true }),
            },
          },
        };
      },
      rename: async () => ({ ok: true }),
      archive: async () => ({ ok: true }),
      restore: async () => ({ ok: true }),
      pin: async () => ({ ok: true }),
      fork: async () => ({ ok: true }),
      stop: async () => ({ ok: true }),
      follow: async () => ({ ok: true }),
      unfollow: async () => ({ ok: true }),
      reorder: async () => ({ ok: true }),
    },
    chat: {
      history: async () => ({ ok: true, data: [] }),
      send: async () => ({ ok: true, data: { ok: true, accepted: true } }),
      steer: async () => ({ ok: true }),
      queue: async () => ({ ok: true }),
      abort: async () => ({ ok: true }),
      exportMarkdown: async () => ({ ok: true, data: "" }),
    },
  };

  let emitCount = 0;
  const emit = () => {
    emitCount += 1;
  };
  const providerActions = createElectronProviderActions({
    api,
    state,
    emit,
    recordError: () => {},
  });

  // A. getMcpCatalog hydrates mcpCatalogByNode & syncs externalEnginesByNode
  const catRes = await providerActions.getMcpCatalog!("local");
  assert.equal(catRes.ok, true);
  assert.deepEqual(
    state.externalEnginesByNode.local?.[0]?.defaultMcpServerNames,
    ["fs"],
  );

  // B. setEngineMcpDefaults updates both mcpCatalogByNode and externalEnginesByNode
  const saveRes = await providerActions.setEngineMcpDefaults!("local", "agy", []);
  assert.equal(saveRes.ok, true);
  assert.deepEqual(
    state.mcpCatalogByNode.local?.engines["acp:agy"]?.defaultServerNames,
    [],
  );
  assert.deepEqual(
    state.externalEnginesByNode.local?.[0]?.defaultMcpServerNames,
    [],
  );

  // C. Draft additionalDirectories normalization, cwd-change clear, engine-switch clear, and materialization
  const sessionActions = createElectronSessionActions({
    api,
    state,
    emit,
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => undefined,
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });
  const extraActions = createElectronExtraActions({
    api,
    state,
    emit,
    recordError: () => {},
    nodeIdFor: () => "local",
    hydrateNode: async () => {},
    refreshWorkbench: async () => {},
    archiveSession: async () => ({ ok: true }),
    createSession: sessionActions.createSession,
  });

  state.draftSession = makeSession({
    id: "draft:local:metis",
    isDraft: true,
    cwd: "/work/metis",
    provider: "acp:agy",
    model: "claude-sonnet",
  });

  // Normalize (trim, dedup, drop cwd)
  sessionActions.setDraftAdditionalDirectories!("draft:local:metis", [
    " /work/docs ",
    "/work/metis",
    "/work/docs/",
    "/work/shared",
  ]);
  assert.deepEqual(state.draftSession.draftAdditionalDirectories, [
    "/work/docs",
    "/work/shared",
  ]);

  // Switching Draft to existing worktree (different cwd) clears draftAdditionalDirectories
  sessionActions.setDraftGitConfig({
    mode: "existing-worktree",
    worktreePath: "/work/metis-wt-1",
    worktreeBranch: "feat/wt",
  });
  assert.equal(state.draftSession.draftAdditionalDirectories, undefined);

  // Re-attach and switch Draft engine to unsupported engine (opencode) -> clears draftAdditionalDirectories
  sessionActions.setDraftAdditionalDirectories!("draft:local:metis", [
    "/work/docs",
  ]);
  assert.deepEqual(state.draftSession.draftAdditionalDirectories, [
    "/work/docs",
  ]);
  await extraActions.selectModel(
    "local",
    "acp:opencode",
    "gpt-5",
    undefined,
    "draft:local:metis",
  );
  assert.equal(state.draftSession.draftAdditionalDirectories, undefined);

  // Switch back to supported agy, attach dirs, and materialize via sendMessage
  await extraActions.selectModel(
    "local",
    "acp:agy",
    "claude-sonnet",
    undefined,
    "draft:local:metis",
  );
  sessionActions.setDraftGitConfig({ mode: "local" });
  sessionActions.setDraftAdditionalDirectories!("draft:local:metis", [
    "/work/docs",
    "/work/shared",
  ]);

  const sendRes = await sessionActions.sendMessage("draft:local:metis", "Hello");
  assert.equal(sendRes?.ok, true);
  assert.equal(createSessionCalls.length, 1);
  assert.deepEqual(createSessionCalls[0]?.additionalDirectories, [
    "/work/docs",
    "/work/shared",
  ]);
  // Option A: mcpServerNames omitted so server applies persisted engine defaults
  assert.equal("mcpServerNames" in (createSessionCalls[0] ?? {}), false);

  const materialized = state.sessions.find((s) => s.id === "acp-agy-created");
  assert.ok(materialized);
  assert.deepEqual(materialized.additionalDirectories, [
    "/work/docs",
    "/work/shared",
  ]);
  assert.deepEqual(materialized.mcpServerNames, ["fs"]);
  assert.equal(materialized.draftAdditionalDirectories, undefined);
  assert.ok(emitCount > 0);
});
