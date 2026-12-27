import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type { HostRuntimeCapabilities } from "@metis/protocol/runtime";
import type { ElectronDesktopApi } from "../renderer/bridge/electron-ipc-types.ts";
import type {
  DesktopSnapshot,
  ExternalEngineInfo,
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

const { resolveSessionRuntimeCapabilities } = await import(
  "../renderer/bridge/session-runtime.ts"
);
const {
  cloneDesktopSnapshotShallow,
  createSnapshotCloneCache,
} = await import("../renderer/bridge/snapshot-clone.ts");
const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const { createElectronSessionActions } = await import(
  "../renderer/bridge/electron-session-actions.ts"
);
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const { RewindConfirmModal } = await import(
  "../renderer/components/RewindConfirmModal.tsx"
);
const { ThreadHeader } = await import(
  "../renderer/components/ThreadHeader.tsx"
);
const { SessionContextMenu } = await import(
  "../renderer/components/SessionContextMenu.tsx"
);
const {
  canEditAndForkMessage,
  canForkFromAssistantMessage,
  canRewindToMessage,
  computeRewindPreview,
  findPreviousRewindTarget,
} = await import("../renderer/components/fork-rewind-utils.ts");
const { createDesktopCommands } = await import(
  "../renderer/useDesktopCommands.ts"
);

function makeHost(id = "local", name = "local-mac"): HostNode {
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

function makeSession(
  id: string,
  overrides: Partial<SessionItem> = {},
): SessionItem {
  return {
    id,
    title: `Session ${id}`,
    hostId: "local",
    hostName: "local-mac",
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

function makeMsg(
  id: string,
  role: "user" | "assistant",
  seq: number,
  content: string,
  overrides: Partial<MessageItem> = {},
): MessageItem {
  return {
    id,
    seq,
    role,
    content,
    timestamp: "12:00",
    ...overrides,
  };
}

test("resolveSessionRuntimeCapabilities resolves DSH, fork-only ACP, fork+rewind ACP, unsupported ACP, and engine fallbacks", () => {
  const dshSession = makeSession("s-dsh-1");
  const dshCaps = resolveSessionRuntimeCapabilities(dshSession);
  assert.equal(dshCaps.canFork, true);
  assert.equal(dshCaps.canCursorFork, true);
  assert.equal(dshCaps.canRewind, false);
  assert.equal(dshCaps.rewindsFiles, false);

  const forkOnlyAcp = makeSession("acp-opencode-1", {
    provider: "acp:opencode",
    capabilities: makeCaps({
      supportsFork: true,
      supportsCursorFork: false,
      supportsRewind: false,
    }),
  });
  const forkOnlyCaps = resolveSessionRuntimeCapabilities(forkOnlyAcp);
  assert.equal(forkOnlyCaps.canFork, true);
  assert.equal(forkOnlyCaps.canCursorFork, false);
  assert.equal(forkOnlyCaps.canRewind, false);
  assert.equal(forkOnlyCaps.rewindsFiles, false);

  const forkAndRewindAcp = makeSession("acp-claude-1", {
    provider: "acp:claude-code",
    capabilities: makeCaps({
      supportsFork: true,
      supportsCursorFork: true,
      supportsRewind: true,
      rewindsFiles: true,
    }),
  });
  const fullCaps = resolveSessionRuntimeCapabilities(forkAndRewindAcp);
  assert.equal(fullCaps.canFork, true);
  assert.equal(fullCaps.canCursorFork, true);
  assert.equal(fullCaps.canRewind, true);
  assert.equal(fullCaps.rewindsFiles, true);

  const unsupportedAcp = makeSession("acp-agy-1", {
    provider: "acp:agy",
  });
  const unsupportedCaps = resolveSessionRuntimeCapabilities(unsupportedAcp);
  assert.equal(unsupportedCaps.canFork, false);
  assert.equal(unsupportedCaps.canCursorFork, false);
  assert.equal(unsupportedCaps.canRewind, false);
  assert.equal(unsupportedCaps.rewindsFiles, false);

  // Fallback to externalEnginesByNode when session summary omits capabilities
  const engineFallback: ExternalEngineInfo = {
    id: "claude-code",
    displayName: "Claude Code",
    command: "claude-agent-acp",
    status: "ready",
    enabled: true,
    capabilities: {
      supportsFork: true,
      supportsCursorFork: true,
      supportsRewind: true,
      rewindsFiles: false,
    },
  };
  const acpWithoutSessionCaps = makeSession("acp-claude-code-2", {
    provider: "acp:claude-code",
  });
  const fallbackCaps = resolveSessionRuntimeCapabilities(
    acpWithoutSessionCaps,
    [engineFallback],
  );
  assert.equal(fallbackCaps.canFork, true);
  assert.equal(fallbackCaps.canCursorFork, true);
  assert.equal(fallbackCaps.canRewind, true);
  assert.equal(fallbackCaps.rewindsFiles, false);

  // Message-level hover action predicates obey capability matrix
  const uWithCursor = makeMsg("m-u1", "user", 1, "hi", { cursorId: "c1" });
  const uNoCursor = makeMsg("m-u2", "user", 2, "hi2");
  const aWithCursor = makeMsg("m-a1", "assistant", 3, "ok", { cursorId: "c2" });
  const aNoCursor = makeMsg("m-a2", "assistant", 4, "ok2");

  assert.equal(canEditAndForkMessage(dshSession, uNoCursor, dshCaps, true), true);
  assert.equal(
    canEditAndForkMessage(forkAndRewindAcp, uWithCursor, fullCaps, true),
    true,
  );
  assert.equal(
    canEditAndForkMessage(forkAndRewindAcp, uNoCursor, fullCaps, true),
    false,
  );
  assert.equal(
    canEditAndForkMessage(forkOnlyAcp, uWithCursor, forkOnlyCaps, true),
    false,
  );
  assert.equal(
    canForkFromAssistantMessage(forkOnlyAcp, aNoCursor, true, forkOnlyCaps, true),
    true,
  );
  assert.equal(
    canForkFromAssistantMessage(forkOnlyAcp, aNoCursor, false, forkOnlyCaps, true),
    false,
  );
  assert.equal(
    canForkFromAssistantMessage(forkAndRewindAcp, aWithCursor, false, fullCaps, true),
    true,
  );
  assert.equal(
    canRewindToMessage(forkAndRewindAcp, uWithCursor, fullCaps, true),
    true,
  );
  assert.equal(
    canRewindToMessage(forkAndRewindAcp, uNoCursor, fullCaps, true),
    false,
  );
  assert.equal(
    canRewindToMessage(forkAndRewindAcp, uWithCursor, fullCaps, false),
    false,
  );
});

test("RewindConfirmModal renders honest file boundary copy, turn count, snippet, safe fork alternative, and cancel default focus", () => {
  const htmlWithFiles = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(RewindConfirmModal, {
        sessionTitle: "Refactor parser",
        removedTurnCount: 3,
        firstRemovedSnippet: "请把 tokenizer 改写成状态机",
        rewindsFiles: true,
        canFork: true,
        onCancel: () => {},
        onConfirmRewind: () => {},
        onForkInstead: () => {},
      }),
    ),
  );
  assert.match(htmlWithFiles, /将永久移除后续 3 轮对话/);
  assert.match(htmlWithFiles, /请把 tokenizer 改写成状态机/);
  assert.match(htmlWithFiles, /data-testid="rewind-files-warning"/);
  assert.match(htmlWithFiles, /同时回滚工作区文件改动/);
  assert.match(htmlWithFiles, /data-testid="rewind-fork-instead-btn"/);
  assert.match(htmlWithFiles, /改为无损分叉/);
  assert.match(htmlWithFiles, /data-testid="rewind-confirm-cancel"/);
  // Cancel button must be rendered before confirm submit button; submit must never carry autofocus
  const cancelBtnMatch = htmlWithFiles.match(
    /<button[^>]*data-testid="rewind-confirm-cancel"[^>]*>/,
  );
  assert.ok(cancelBtnMatch);
  const submitBtnMatch = htmlWithFiles.match(
    /<button[^>]*data-testid="rewind-confirm-submit"[^>]*>/,
  );
  assert.ok(submitBtnMatch);
  assert.doesNotMatch(submitBtnMatch[0], /autofocus/i);

  const htmlContextOnly = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(RewindConfirmModal, {
        sessionTitle: "Brainstorm API",
        removedTurnCount: 1,
        rewindsFiles: false,
        canFork: false,
        onCancel: () => {},
        onConfirmRewind: () => {},
      }),
    ),
  );
  assert.match(htmlContextOnly, /data-testid="rewind-files-note"/);
  assert.match(
    htmlContextOnly,
    /仅回退对话上下文，不会自动撤销已修改的磁盘文件/,
  );
  assert.doesNotMatch(htmlContextOnly, /同时回滚工作区文件改动/);
  assert.doesNotMatch(htmlContextOnly, /改为无损分叉/);
});

test("SessionContextMenu enables Fork for fork-capable ACP and shows exact disabled tooltip when unsupported", () => {
  const forkableAcp = makeSession("acp-claude-1", {
    provider: "acp:claude-code",
    capabilities: makeCaps({ supportsFork: true }),
  });
  const htmlEnabled = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(SessionContextMenu, {
        menu: {
          session: forkableAcp,
          x: 20,
          y: 20,
          hasCompletedTurn: true,
        },
        onClose: () => {},
        onRename: () => {},
        onFork: () => {},
        onStopRun: () => {},
        onArchive: () => {},
        onRestore: () => {},
      }),
    ),
  );
  assert.match(htmlEnabled, /Fork 会话/);
  assert.doesNotMatch(htmlEnabled, /当前引擎不支持分叉/);

  const unsupportedAcp = makeSession("acp-agy-1", {
    provider: "acp:agy",
    capabilities: makeCaps({ supportsFork: false }),
  });
  const htmlDisabled = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(SessionContextMenu, {
        menu: {
          session: unsupportedAcp,
          x: 20,
          y: 20,
          hasCompletedTurn: true,
        },
        onClose: () => {},
        onRename: () => {},
        onFork: () => {},
        onStopRun: () => {},
        onArchive: () => {},
        onRestore: () => {},
      }),
    ),
  );
  assert.match(htmlDisabled, /title="当前引擎不支持分叉"/);
  assert.match(htmlDisabled, /disabled=""/);
});

test("ThreadHeader renders clickable parent fork badge when parent exists and muted read-only badge when parent is deleted", () => {
  const parent = makeSession("acp-claude-parent", {
    title: "原始架构讨论",
    provider: "acp:claude-code",
  });
  const child = makeSession("acp-claude-child", {
    title: "架构讨论 (分支)",
    provider: "acp:claude-code",
    forkedFromSessionId: parent.id,
    forkedAtSeq: 4,
    forkedAtCursorId: "cur-4",
  });
  const orphanChild = makeSession("acp-claude-orphan", {
    title: "孤立分支",
    provider: "acp:claude-code",
    forkedFromSessionId: "deleted-parent-id",
  });

  const archivedParent = makeSession("dsh-parent-archived", {
    title: "归档的父会话",
    archived: true,
  });
  const dshChild = makeSession("dsh-child-legacy", {
    title: "DSH 分支",
    parentSessionId: archivedParent.id,
    forkedAtSeq: 2,
  });

  const snapshot: DesktopSnapshot = {
    ...buildInitialLiveSnapshot(),
    hosts: [makeHost()],
    sessions: [parent, child, orphanChild, archivedParent, dshChild],
    activeSessionId: child.id,
  };
  const bridgeStub = {
    selectSession: async () => {},
  } as unknown as RendererBridge;

  const renderHeader = (sess: SessionItem) =>
    renderToStaticMarkup(
      React.createElement(
        MetisBridgeContext.Provider,
        {
          value: {
            bridge: bridgeStub,
            snapshot,
            theme: "dark",
            setTheme: () => {},
          },
        },
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(ThreadHeader, {
            session: sess,
            hosts: snapshot.hosts,
            sidebarOpen: true,
            density: "standard",
            onChangeDensity: () => {},
            onRenameSession: () => {},
            onArchiveToggle: () => {},
          }),
        ),
      ),
    );

  const htmlClickable = renderHeader(child);
  assert.match(htmlClickable, /<button[^>]*data-testid="thread-fork-lineage-btn"/);
  assert.match(htmlClickable, /原始架构讨论/);
  assert.match(htmlClickable, /Fork #4/);

  const htmlMissing = renderHeader(orphanChild);
  assert.match(htmlMissing, /<span[^>]*data-testid="thread-fork-lineage-missing"/);
  assert.match(htmlMissing, /title="原会话已删除"/);
  assert.doesNotMatch(htmlMissing, /data-testid="thread-fork-lineage-btn"/);

  const htmlArchivedDshParent = renderHeader(dshChild);
  assert.match(
    htmlArchivedDshParent,
    /<button[^>]*data-testid="thread-fork-lineage-btn"/,
  );
  assert.match(htmlArchivedDshParent, /归档的父会话/);
  assert.match(htmlArchivedDshParent, /Fork #2/);
});

test("snapshot-clone deep-clones cursorId and fork lineage fields and detects cursorId mutations on prefix and tail messages", () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()];
  state.sessions = [
    makeSession("acp-claude-1", {
      provider: "acp:claude-code",
      forkedFromSessionId: "acp-claude-0",
      forkedAtSeq: 2,
      forkedAtCursorId: "cur-root",
      latestCursorId: "cur-1",
    }),
  ];
  state.messagesBySession["acp-claude-1"] = [
    makeMsg("m1", "user", 1, "turn 1", { cursorId: "cur-1" }),
    makeMsg("m2", "assistant", 2, "reply 1", { streaming: true }),
  ];

  const cache = createSnapshotCloneCache();
  const snap1 = cloneDesktopSnapshotShallow(state, { cache });
  assert.equal(snap1.sessions[0]?.forkedFromSessionId, "acp-claude-0");
  assert.equal(snap1.sessions[0]?.forkedAtSeq, 2);
  assert.equal(snap1.sessions[0]?.forkedAtCursorId, "cur-root");
  assert.equal(snap1.sessions[0]?.latestCursorId, "cur-1");
  assert.equal(snap1.messagesBySession["acp-claude-1"]?.[0]?.cursorId, "cur-1");
  assert.equal(
    snap1.messagesBySession["acp-claude-1"]?.[1]?.cursorId,
    undefined,
  );

  // Mutate tail cursorId in place (e.g. cursor_update arrives while streaming)
  state.messagesBySession["acp-claude-1"]![1]!.cursorId = "cur-2";
  state.sessions[0]!.latestCursorId = "cur-2";
  const snap2 = cloneDesktopSnapshotShallow(state, { cache });
  assert.equal(snap2.messagesBySession["acp-claude-1"]?.[1]?.cursorId, "cur-2");
  assert.equal(snap2.sessions[0]?.latestCursorId, "cur-2");
  // Previous snapshot remains isolated
  assert.equal(
    snap1.messagesBySession["acp-claude-1"]?.[1]?.cursorId,
    undefined,
  );

  // Mutate prefix cursorId in place alongside a streaming tail delta (streaming fast-path)
  state.messagesBySession["acp-claude-1"]![0]!.cursorId = "cur-1-updated";
  state.messagesBySession["acp-claude-1"]![1]!.content += " ...";
  const snap3 = cloneDesktopSnapshotShallow(state, { cache });
  assert.equal(
    snap3.messagesBySession["acp-claude-1"]?.[0]?.cursorId,
    "cur-1-updated",
  );
});

test("electron-session-actions wires forkSession and rewindSession with history cache invalidation, forced reload, and 409 busy handling", async () => {
  const state = buildInitialLiveSnapshot();
  state.hosts = [makeHost()];
  state.sessions = [
    makeSession("acp-claude-1", {
      provider: "acp:claude-code",
      latestCursorId: "cur-2",
      plan: { entries: [{ content: "step 1", status: "in_progress" }] },
    }),
  ];
  state.messagesBySession["acp-claude-1"] = [
    makeMsg("m1", "user", 1, "first", { cursorId: "cur-1" }),
    makeMsg("m2", "assistant", 2, "reply 1", { cursorId: "cur-2" }),
  ];

  const invalidated: string[] = [];
  const resetSessions: string[] = [];
  const polledSessions: string[] = [];
  const startedPolling: string[] = [];
  let rewindBusy = false;
  let rewindUnsupported = false;

  const api: ElectronDesktopApi = {
    runtime: {
      engines: async () => ({ ok: true, data: { engines: [] } }),
      sessionEvents: async () => ({
        ok: true,
        data: {
          sessionId: "acp-claude-1",
          protocol: "acp",
          events: [],
          lastSeq: 1,
          hasMore: false,
        },
      }),
      sessionFork: async (req) => ({
        ok: true,
        data: {
          ok: true,
          supported: true,
          sessionId: "acp-claude-fork-1",
          forkedFromSessionId: req.sessionId,
          forkedAtCursorId: req.cursorId,
        },
      }),
      sessionRewind: async (req) => {
        if (rewindBusy) {
          return {
            ok: false,
            code: "SESSION_BUSY",
            error: "HTTP 409 SESSION_BUSY",
          };
        }
        if (rewindUnsupported) {
          return {
            ok: true,
            data: {
              ok: false,
              supported: false,
              sessionId: req.sessionId,
              message: "当前引擎不支持会话回退",
            },
          };
        }
        return {
          ok: true,
          data: {
            ok: true,
            supported: true,
            sessionId: req.sessionId,
            cursorId: req.cursorId,
            rewindsFiles: false,
          },
        };
      },
    },
  };

  const actions = createElectronSessionActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => undefined,
    followActive: async () => {},
    hydrateAndSync: async () => {
      if (!state.sessions.some((s) => s.id === "acp-claude-fork-1")) {
        state.sessions.push(
          makeSession("acp-claude-fork-1", {
            provider: "acp:claude-code",
          }),
        );
      }
    },
    acpPoller: {
      startPolling: (_nodeId, sid) => {
        startedPolling.push(sid);
      },
      stopPolling: () => {},
      pollOnce: async (_nodeId, sid) => {
        polledSessions.push(sid);
        state.messagesBySession[sid] = [
          makeMsg("m1", "user", 1, "first", { cursorId: "cur-1" }),
        ];
      },
      resetSession: (sid) => {
        resetSessions.push(sid);
      },
      isPolling: (sid) => sid === "acp-claude-1",
      resolvePermissionOptionId: () => undefined,
      dispose: () => {},
    },
    onInvalidateSessionHistoryCache: async (hostId, sid) => {
      invalidated.push(`${hostId}:${sid}`);
    },
  });

  const forked = await actions.forkSession("acp-claude-1", { cursorId: "cur-1" });
  assert.ok(forked);
  assert.equal(forked.id, "acp-claude-fork-1");
  assert.equal(forked.forkedFromSessionId, "acp-claude-1");
  assert.equal(forked.forkedAtCursorId, "cur-1");
  assert.equal(state.activeSessionId, "acp-claude-fork-1");

  state.activeSessionId = "acp-claude-1";
  const rewound = await actions.rewindSession("acp-claude-1", {
    cursorId: "cur-1",
    messageId: "m1",
  });
  assert.equal(rewound.ok, true);
  assert.deepEqual(invalidated, ["local:acp-claude-1"]);
  assert.deepEqual(resetSessions, ["acp-claude-1"]);
  assert.deepEqual(polledSessions, ["acp-claude-1"]);
  assert.deepEqual(startedPolling, ["acp-claude-1"]);
  assert.equal(state.sessions[0]?.plan, null);
  assert.equal(state.sessions[0]?.latestCursorId, "cur-1");
  assert.equal(state.messagesBySession["acp-claude-1"]?.length, 1);

  // 409 SESSION_BUSY returns structured error without corrupting local messages
  rewindBusy = true;
  const busyRes = await actions.rewindSession("acp-claude-1", {
    cursorId: "cur-1",
  });
  assert.equal(busyRes.ok, false);
  assert.match(busyRes.message ?? "", /停止后再回退/);
  assert.equal(state.messagesBySession["acp-claude-1"]?.length, 1);

  // { ok: false, supported: false } returns gracefully without wiping messages
  rewindBusy = false;
  rewindUnsupported = true;
  const unsupRes = await actions.rewindSession("acp-claude-1", {
    cursorId: "cur-1",
  });
  assert.equal(unsupRes.ok, false);
  assert.equal(unsupRes.supported, false);
  assert.equal(state.messagesBySession["acp-claude-1"]?.length, 1);
});

test("Mod+K desktop commands gate fork, rewind last turn, and jump to fork parent by real capabilities and lineage", () => {
  const parent = makeSession("acp-claude-parent", {
    title: "Parent",
    provider: "acp:claude-code",
  });
  const active = makeSession("acp-claude-child", {
    title: "Child",
    provider: "acp:claude-code",
    forkedFromSessionId: parent.id,
    capabilities: makeCaps({
      supportsFork: true,
      supportsCursorFork: true,
      supportsRewind: true,
    }),
  });
  const messages = [
    makeMsg("u1", "user", 1, "first question", { cursorId: "cur-1" }),
    makeMsg("a1", "assistant", 2, "first answer", { cursorId: "cur-2" }),
    makeMsg("u2", "user", 3, "second question", { cursorId: "cur-3" }),
    makeMsg("a2", "assistant", 4, "second answer", { cursorId: "cur-4" }),
  ];
  const prevTarget = findPreviousRewindTarget(messages);
  assert.ok(prevTarget);
  assert.equal(prevTarget.cursorId, "cur-2");
  assert.equal(prevTarget.preview.removedTurnCount, 1);
  assert.equal(prevTarget.preview.firstRemovedSnippet, "second question");

  const previewFromFirstUser = computeRewindPreview(messages, "u1");
  assert.equal(previewFromFirstUser.removedTurnCount, 1);
  assert.equal(previewFromFirstUser.firstRemovedSnippet, "second question");

  const snapshot: DesktopSnapshot = {
    ...buildInitialLiveSnapshot(),
    hosts: [makeHost()],
    sessions: [parent, active],
    activeSessionId: active.id,
    messagesBySession: { [active.id]: messages },
  };
  let jumpedParent: string | null = null;
  const ref = {
    current: {
      bridge: {} as RendererBridge,
      snapshot,
      activeSession: active,
      activeNodeId: "local",
      activeWorkspaceId: "metis",
      primaryTab: "sessions" as const,
      sidebarOpen: true,
      diffPanelOpen: false,
      terminalOpen: false,
      composerTextareaRef: { current: null },
      setPrimaryTab: () => {},
      setSidebarOpen: () => {},
      setDiffPanelOpen: () => {},
      setInspectorFullWidth: () => {},
      setTerminalOpen: () => {},
      toggleCommandPalette: () => {},
      openSettings: () => {},
      toggleSettings: () => {},
      toggleShortcutSheet: () => {},
      focusNextAttention: () => {},
      onSelectSession: (id: string) => {
        jumpedParent = id;
      },
      kb: {} as never,
    },
  };
  const cmds = createDesktopCommands(ref, {
    hasActiveSession: true,
    hasActiveGitSession: false,
    isActiveWorktreeSession: false,
    canForkActiveSession: true,
    canRewindActiveSession: true,
    hasForkParentSession: true,
    hasThemeToggle: false,
  });

  const forkCmd = cmds.find((c) => c.id === "session.fork");
  const rewindCmd = cmds.find((c) => c.id === "session.rewind-last-turn");
  const parentCmd = cmds.find((c) => c.id === "session.jump-fork-parent");
  assert.ok(forkCmd);
  assert.ok(rewindCmd);
  assert.equal(rewindCmd.title, "回退上一轮…");
  assert.ok(parentCmd);
  assert.equal(parentCmd.title, "返回分叉父会话");

  const evalCtx = { hasOverlay: false, isTextInput: false } as never;
  assert.equal(forkCmd.when?.(evalCtx), true);
  assert.equal(rewindCmd.when?.(evalCtx), true);
  assert.equal(parentCmd.when?.(evalCtx), true);

  parentCmd.run();
  assert.equal(jumpedParent, parent.id);

  // Busy session disables both fork and rewind predicates
  active.status = "running";
  assert.equal(forkCmd.when?.(evalCtx), false);
  assert.equal(rewindCmd.when?.(evalCtx), false);
});
