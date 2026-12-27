import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type {
  DesktopSnapshot,
  RendererBridge,
  SessionItem,
  ToolCallItem,
} from "../renderer/bridge/types.ts";
import {
  getChordHints,
  matchCommand,
} from "../renderer/keyboard/registry.ts";
import type { FocusRegionId, KeyContext } from "../renderer/keyboard/types.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.endsWith(".css") && context.parentURL?.includes("/renderer/")) {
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

const { isSubagentToolName, matchSubagentChildForTool } = await import(
  "../renderer/components/ToolTimeline.tsx"
);
const { parsePaletteQuery } = await import(
  "../renderer/components/CommandPalette.tsx"
);
const { createDesktopCommands } = await import(
  "../renderer/useDesktopCommands.ts"
);
const { SessionSubagentStrip, collectChildSubagents } = await import(
  "../renderer/components/SessionSubagentStrip.tsx"
);
const { SubagentInstrumentBar } = await import(
  "../renderer/components/SubagentInstrumentBar.tsx"
);

function makeSession(
  id: string,
  overrides: Partial<SessionItem> = {},
): SessionItem {
  return {
    id,
    title: `Session ${id}`,
    hostId: "local",
    hostName: "本机",
    isRemote: false,
    project: "metis",
    cwd: "/work/metis",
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
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: "0",
    },
    ...overrides,
  };
}

function makeSnapshot(
  overrides: Partial<DesktopSnapshot> = {},
): DesktopSnapshot {
  return {
    fixture: "normal",
    isLiveMode: false,
    zoomFactor: 1,
    themePreference: "dark",
    defaultDensity: "standard",
    hiddenHostIds: [],
    effortByModel: {},
    modelCatalogByNode: {},
    providersByNode: {},
    mcpServersByNode: {},
    hosts: [],
    sessions: [],
    draftSession: null,
    activeSessionId: null,
    activeWorkspace: null,
    messagesBySession: {},
    pendingApprovalsBySession: {},
    pendingQuestionsBySession: {},
    queuedMessagesBySession: {},
    workItems: [],
    identityFingerprint: "test",
    hubUrl: "",
    hubConnected: false,
    directNodes: [],
    settingsByNode: {},
    terminals: [],
    gitStatusByCwd: {},
    worktreesByRepo: {},
    ...overrides,
  };
}

function makeKeyContext(overrides: Partial<KeyContext> = {}): KeyContext {
  return {
    region: "stream",
    isTextInput: false,
    isComposing: false,
    hasOverlay: false,
    hasPendingApproval: false,
    approvalRisk: "none",
    hasPendingQuestion: false,
    isStreaming: false,
    chordPrefix: null,
    ...overrides,
  };
}

test("isSubagentToolName identifies subagent/delegate tools and rejects regular tools", () => {
  assert.equal(isSubagentToolName("subagent"), true);
  assert.equal(isSubagentToolName("spawn_subagent"), true);
  assert.equal(isSubagentToolName("delegate_task"), true);
  assert.equal(isSubagentToolName("Task"), true);
  assert.equal(isSubagentToolName("bash"), false);
  assert.equal(isSubagentToolName("read_file"), false);
});

test("matchSubagentChildForTool matches by childSessionId, label, or unambiguous single child", () => {
  const parent = makeSession("parent-1", {
    title: "Refactor auth",
    subagentChildren: [
      { id: "sub-a", mode: "one-shot", label: "Audit JWT tokens", name: "jwt-auditor" },
      { id: "sub-b", mode: "continuable", label: "Write unit tests", name: "test-writer" },
      { id: "ext-only", mode: "external", label: "External worker" },
    ],
  });
  const subA = makeSession("sub-a", {
    title: "Audit JWT tokens",
    parentSessionId: "parent-1",
    origin: "subagent",
    subagentMode: "one-shot",
    subagentLabel: "Audit JWT tokens",
    subagentName: "jwt-auditor",
  });
  const subB = makeSession("sub-b", {
    title: "Write unit tests",
    parentSessionId: "parent-1",
    origin: "subagent",
    subagentMode: "continuable",
    subagentLabel: "Write unit tests",
    subagentName: "test-writer",
  });
  const allSessions = [parent, subA, subB];

  // 1. Direct JSON output childSessionId match
  const byJsonId: ToolCallItem = {
    id: "tc-1",
    name: "subagent",
    summary: "spawn",
    status: "done",
    durationMs: 1200,
    outputPreview: JSON.stringify({ childSessionId: "sub-b", status: "done" }),
  };
  assert.equal(matchSubagentChildForTool(byJsonId, parent, allSessions)?.id, "sub-b");

  // 2. Raw truncated preview containing child ID
  const byRawId: ToolCallItem = {
    id: "tc-2",
    name: "custom_runner",
    summary: "completed sub-a",
    status: "done",
    durationMs: 400,
    outputPreview: "Spawned child session sub-a ... (truncated)",
  };
  assert.equal(matchSubagentChildForTool(byRawId, parent, allSessions)?.id, "sub-a");

  // 3. Label/name match when multiple children exist
  const byLabel: ToolCallItem = {
    id: "tc-3",
    name: "delegate",
    summary: "Audit JWT tokens",
    status: "running",
    durationMs: 0,
    inputPreview: JSON.stringify({ name: "jwt-auditor", prompt: "Inspect JWT" }),
  };
  assert.equal(matchSubagentChildForTool(byLabel, parent, allSessions)?.id, "sub-a");

  // 4. Ambiguous multi-child subagent tool with no matching id/label returns null
  const ambiguous: ToolCallItem = {
    id: "tc-4",
    name: "subagent",
    summary: "unrelated task",
    status: "done",
    durationMs: 100,
  };
  assert.equal(matchSubagentChildForTool(ambiguous, parent, allSessions), null);

  // 5. External-only child absent from allSessions is not matched
  const extTool: ToolCallItem = {
    id: "tc-5",
    name: "subagent",
    summary: "External worker",
    status: "done",
    durationMs: 50,
    outputPreview: JSON.stringify({ childSessionId: "ext-only" }),
  };
  assert.equal(matchSubagentChildForTool(extTool, parent, allSessions), null);

  // 6. Single-child unambiguous fallback
  const soloParent = makeSession("parent-solo");
  const soloChild = makeSession("sub-solo", {
    parentSessionId: "parent-solo",
    origin: "subagent",
    subagentMode: "one-shot",
    subagentLabel: "Investigate crash",
  });
  const soloTool: ToolCallItem = {
    id: "tc-6",
    name: "subagent",
    summary: "running task",
    status: "running",
    durationMs: 0,
  };
  assert.equal(
    matchSubagentChildForTool(soloTool, soloParent, [soloParent, soloChild])?.id,
    "sub-solo",
  );

  // 7. Non-subagent tool does not trigger single-child fallback
  const bashTool: ToolCallItem = {
    id: "tc-7",
    name: "bash",
    summary: "git status",
    status: "done",
    durationMs: 20,
  };
  assert.equal(
    matchSubagentChildForTool(bashTool, soloParent, [soloParent, soloChild]),
    null,
  );
});

test("parsePaletteQuery supports workspace (~ and /) alongside command (>), session (#), and host (@)", () => {
  assert.deepEqual(parsePaletteQuery("~ metis"), {
    scope: "workspace",
    term: "metis",
  });
  assert.deepEqual(parsePaletteQuery("/worktree-a"), {
    scope: "workspace",
    term: "worktree-a",
  });
  assert.deepEqual(parsePaletteQuery("#subagent"), {
    scope: "session",
    term: "subagent",
  });
  assert.deepEqual(parsePaletteQuery(">files"), {
    scope: "command",
    term: "files",
  });
  assert.deepEqual(parsePaletteQuery("@prod"), {
    scope: "host",
    term: "prod",
  });
  assert.deepEqual(parsePaletteQuery("  readme  "), {
    scope: "all",
    term: "readme",
  });
});

test("createDesktopCommands wires g f, g d, and g p chords with Helix hints and subagent parent navigation", () => {
  const prevRaf = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
    cb(0);
    return 0;
  }) as typeof requestAnimationFrame;

  try {
    let diffOpen = false;
    let inspectorTab: "diff" | "files" = "diff";
    let activeRegion: FocusRegionId = "stream";
    const selectedSessions: string[] = [];

    const subagent = makeSession("sub-1", {
      origin: "subagent",
      parentSessionId: "parent-1",
      subagentMode: "one-shot",
    });

    const ref = {
      current: {
        bridge: {} as RendererBridge,
        snapshot: makeSnapshot({ sessions: [makeSession("parent-1"), subagent] }),
        activeSession: subagent as SessionItem | null,
        activeNodeId: "local",
        activeWorkspaceId: "metis",
        primaryTab: "sessions" as const,
        sidebarOpen: true,
        diffPanelOpen: diffOpen,
        inspectorTab,
        terminalOpen: false,
        composerTextareaRef: { current: null },
        setPrimaryTab: () => {},
        setSidebarOpen: () => {},
        setDiffPanelOpen: (next: boolean | ((v: boolean) => boolean)) => {
          diffOpen = typeof next === "function" ? next(diffOpen) : next;
          ref.current.diffPanelOpen = diffOpen;
        },
        setInspectorTab: (tab: "diff" | "files") => {
          inspectorTab = tab;
          ref.current.inspectorTab = tab;
        },
        setInspectorFullWidth: () => {},
        setTerminalOpen: () => {},
        toggleCommandPalette: () => {},
        openSettings: () => {},
        toggleSettings: () => {},
        toggleShortcutSheet: () => {},
        focusNextAttention: () => {},
        onSelectSession: (id: string) => {
          selectedSessions.push(id);
        },
        kb: {
          activeRegion,
          isMac: false,
          commands: [],
          pendingChord: null,
          showChordHint: false,
          escStopHint: false,
          shortcutSheetOpen: false,
          setShortcutSheetOpen: () => {},
          sidebarCursorId: null,
          setSidebarCursorId: () => {},
          registerCommands: () => () => {},
          focusRegion: (r: FocusRegionId) => {
            activeRegion = r;
            ref.current.kb.activeRegion = r;
          },
          toggleFocus: () => {},
          registerOverlay: () => () => {},
        },
      },
    };

    const cmds = createDesktopCommands(ref, {
      hasActiveSession: true,
      hasActiveGitSession: false,
      isActiveWorktreeSession: false,
      hasThemeToggle: false,
    });

    // Chord hints for prefix 'g' include f, d, and p
    const gHints = getChordHints(cmds, "g", undefined, false);
    const hintKeys = new Set(gHints.map((h) => h.key));
    assert.equal(hintKeys.has("f"), true);
    assert.equal(hintKeys.has("d"), true);
    assert.equal(hintKeys.has("p"), true);

    // g f opens Inspector on Files tab and focuses inspector
    const gf = matchCommand(cmds, "f", makeKeyContext({ chordPrefix: "g" }), false);
    assert.equal(gf?.id, "chord.files");
    gf?.run();
    assert.equal(diffOpen, true);
    assert.equal(inspectorTab, "files");
    assert.equal(activeRegion, "inspector");

    // g d switches Inspector to Diff tab and keeps focus on inspector
    const gd = matchCommand(cmds, "d", makeKeyContext({ chordPrefix: "g" }), false);
    assert.equal(gd?.id, "chord.diff");
    gd?.run();
    assert.equal(diffOpen, true);
    assert.equal(inspectorTab, "diff");
    assert.equal(activeRegion, "inspector");

    // g d when already open on Diff and focused on inspector toggles closed
    gd?.run();
    assert.equal(diffOpen, false);
    assert.equal(activeRegion, "stream");

    // g p navigates back to parentSessionId when activeSession is a subagent
    const gp = matchCommand(cmds, "p", makeKeyContext({ chordPrefix: "g" }), false);
    assert.equal(gp?.id, "chord.parent-session");
    gp?.run();
    assert.deepEqual(selectedSessions, ["parent-1"]);

    // g p does NOT match when activeSession is a top-level session
    ref.current.activeSession = makeSession("parent-1");
    assert.equal(
      matchCommand(cmds, "p", makeKeyContext({ chordPrefix: "g" }), false),
      null,
    );

    // input.cycle-effort is disabled for subagents
    ref.current.activeSession = subagent;
    assert.equal(
      matchCommand(cmds, "mod+shift+e", makeKeyContext(), false),
      null,
    );
  } finally {
    globalThis.requestAnimationFrame = prevRaf;
  }
});

test("SessionSubagentStrip returns null on 0 children and renders live dispatch chips, approval tone, settled tone, and expandable drawer", () => {
  // 1. Zero children -> Calm UI 0px null render
  const emptyHtml = renderToStaticMarkup(
    React.createElement(SessionSubagentStrip, {
      parentSessionId: "parent-1",
      childSubagents: [],
      onSelectSubagent: () => {},
    }),
  );
  assert.equal(emptyHtml, "");

  // 2. Active running + waiting subagents -> approval tone summary & chips with Stop button
  const childRun = makeSession("sub-run", {
    origin: "subagent",
    parentSessionId: "parent-1",
    roleId: "explorer",
    roleName: "探索调研员",
    subagentLabel: "排查侧栏代码",
    status: "running",
    subagentCanCancel: true,
    subagentTiming: {
      settledMs: 0,
      active: { since: 1_000_000, through: 1_014_000 },
    },
  });
  const childWait = makeSession("sub-wait", {
    origin: "subagent",
    parentSessionId: "parent-1",
    roleId: "worker",
    roleName: "执行子代理",
    subagentLabel: "写入迁移脚本",
    status: "approval",
  });
  const childDone = makeSession("sub-done", {
    origin: "subagent",
    parentSessionId: "parent-1",
    roleId: "reviewer",
    roleName: "对抗审查顾问",
    subagentLabel: "审查接口",
    status: "idle",
    subagentTiming: { settledMs: 32_000 },
  });
  const collected = collectChildSubagents("parent-1", [
    makeSession("parent-1"),
    childRun,
    childWait,
    childDone,
    makeSession("sub-archived", {
      origin: "subagent",
      parentSessionId: "parent-1",
      archived: true,
    }),
  ]);
  assert.equal(collected.length, 3);

  const liveHtml = renderToStaticMarkup(
    React.createElement(SessionSubagentStrip, {
      parentSessionId: "parent-1",
      childSubagents: collected,
      onSelectSubagent: () => {},
      onStopSubagent: () => {},
      defaultExpanded: true,
      now: () => 1_014_000,
    }),
  );
  assert.match(liveHtml, /data-testid="session-subagent-strip"/);
  assert.match(liveHtml, /data-summary-tone="waiting"/);
  assert.match(liveHtml, /1 待拍板/);
  assert.match(liveHtml, /1 运行中/);
  assert.match(liveHtml, /data-testid="session-subagent-chip-sub-run"/);
  assert.match(liveHtml, /data-testid="session-subagent-stop-sub-run"/);
  assert.match(liveHtml, /14s/);
  assert.match(liveHtml, /data-testid="session-subagent-drawer"/);

  // 3. All settled -> quiet settled summary
  const settledHtml = renderToStaticMarkup(
    React.createElement(SessionSubagentStrip, {
      parentSessionId: "parent-1",
      childSubagents: [childDone],
      onSelectSubagent: () => {},
      now: () => 1_050_000,
    }),
  );
  assert.match(settledHtml, /data-summary-tone="settled"/);
  assert.match(settledHtml, /已调度 1 个子代理/);
});

test("SubagentInstrumentBar renders inline sibling stepper [◀ [s] 2/3 [▶ ]s] when siblingSubagents > 1", () => {
  const s1 = makeSession("sub-1", {
    origin: "subagent",
    parentSessionId: "parent-1",
    subagentLabel: "探索 A",
    status: "idle",
  });
  const s2 = makeSession("sub-2", {
    origin: "subagent",
    parentSessionId: "parent-1",
    subagentLabel: "执行 B",
    status: "running",
  });
  const s3 = makeSession("sub-3", {
    origin: "subagent",
    parentSessionId: "parent-1",
    subagentLabel: "审查 C",
    status: "idle",
  });

  const html = renderToStaticMarkup(
    React.createElement(SubagentInstrumentBar, {
      session: s2,
      parentSessionTitle: "主对话",
      siblingSubagents: [s1, s2, s3],
      onSelectSibling: () => {},
      onReturnToParent: () => {},
      now: () => 1_010_000,
    }),
  );
  assert.match(html, /data-testid="subagent-sibling-stepper"/);
  assert.match(html, /data-testid="subagent-sibling-prev"/);
  assert.match(html, /data-testid="subagent-sibling-next"/);
  assert.match(html, /2\/3/);
  assert.match(html, /\[s/);
  assert.match(html, /\]s/);
  assert.match(html, /data-testid="subagent-instrument-back-btn"/);

  // Single subagent hides sibling stepper
  const soloHtml = renderToStaticMarkup(
    React.createElement(SubagentInstrumentBar, {
      session: s2,
      parentSessionTitle: "主对话",
      siblingSubagents: [s2],
      onSelectSibling: () => {},
      onReturnToParent: () => {},
    }),
  );
  assert.equal(soloHtml.includes('data-testid="subagent-sibling-stepper"'), false);
});
