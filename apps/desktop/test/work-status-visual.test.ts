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
  SessionItem,
  ToolCallItem,
  WorkGlassBoxCardDto,
  WorkGraphResponse,
  WorkId,
  WorkRecordDto,
  WorkStatus,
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

const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { createMockBridge } = await import("../renderer/bridge/mock-bridge.ts");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");
const {
  WORK_STATUS_LABEL,
  WORK_STATUS_VALUES,
  formatWorkAccessibleLabel,
  formatWorkStatusLabel,
  normalizeWorkStatus,
} = await import("../renderer/components/work-view-utils.ts");
const { BRIDGE_STATUS_LABEL } = await import(
  "../renderer/components/bridge-view-utils.ts"
);
const { WorkStatusMark, WORK_STATUS_GLYPH } = await import(
  "../renderer/components/WorkStatusMark.tsx"
);
const { MetisWorkCard } = await import(
  "../renderer/components/ToolCallCards.tsx"
);
const { WorkStageDrawer } = await import(
  "../renderer/components/WorkGlassCard.tsx"
);
const { WorkGraphView } = await import(
  "../renderer/components/WorkGraphView.tsx"
);
const { WorkItemHomeView } = await import(
  "../renderer/components/WorkItemHomeView.tsx"
);
const { WorkLedgerView } = await import(
  "../renderer/components/WorkLedgerView.tsx"
);
const { ThreadHeader } = await import(
  "../renderer/components/ThreadHeader.tsx"
);

function makeWorkRecord(status: WorkStatus, id?: string): WorkRecordDto {
  return {
    id: (id ?? `wrk_${status}`) as WorkId,
    title: `事项-${status}`,
    summary: `摘要-${status}`,
    livingSpec: "",
    status,
    cadence: "once",
    cadenceState: {},
    autonomy: "observe",
    prototypeMode: false,
    workspaceMountId: null,
    projectKey: "metis",
    acceptance: [],
    anchors: [],
    traits: {},
    priorityScore: 50,
    ttlAt: null,
    revision: 1,
    createdAt: "2026-12-25T08:00:00.000Z",
    updatedAt: "2026-12-25T09:00:00.000Z",
  };
}

function makeCard(work: WorkRecordDto): WorkGlassBoxCardDto {
  return {
    cardId: `crd_${work.id}`,
    workId: work.id,
    kind: work.status === "review" ? "review" : "decision",
    attentionLevel: "L1",
    createdAt: work.updatedAt,
    l1: {
      badge: WORK_STATUS_LABEL[work.status],
      title: work.title,
      deltaLine: work.summary,
      risk: "low",
      reversible: true,
      intentionalFriction: false,
      confidence: 0.9,
      actions: [],
    },
    l2: {
      rationale: work.summary,
      rejectedOptions: [],
      semanticDiffChunks: [],
      testProofs: [],
      seamfulBlindspots: [],
    },
    l3: {
      artifactRefs: [],
      runIds: [],
      eventSeqRange: [0, 0],
    },
  };
}

function parseOklchHue(cssBlock: string, tokenName: string): number {
  const re = new RegExp(
    `${tokenName}\\s*:\\s*oklch\\(\\s*[0-9.]+\\s+[0-9.]+\\s+([0-9.]+)\\s*\\)`,
  );
  const match = re.exec(cssBlock);
  assert.ok(match?.[1], `Expected OKLCH literal for ${tokenName}`);
  return Number(match[1]);
}

function angularHueDistance(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

test("WorkStatusMark renders 9 pairwise-distinct glyphs, status classes, active pulse, and accessible labels", () => {
  const glyphKinds = new Set<string>();
  const svgBodies = new Set<string>();

  for (const status of WORK_STATUS_VALUES) {
    const decorativeHtml = renderToStaticMarkup(
      React.createElement(WorkStatusMark, { status }),
    );
    assert.ok(
      decorativeHtml.includes(`class="work-status-mark status-${status}`),
      `missing status class for ${status}: ${decorativeHtml}`,
    );
    assert.ok(
      decorativeHtml.includes(`data-work-status="${status}"`),
      `missing data-work-status for ${status}`,
    );
    const glyph = WORK_STATUS_GLYPH[status];
    assert.ok(
      decorativeHtml.includes(`data-work-glyph="${glyph}"`),
      `missing data-work-glyph for ${status}`,
    );
    assert.ok(decorativeHtml.includes('aria-hidden="true"'));
    assert.equal(decorativeHtml.includes('role="img"'), false);

    if (status === "shaping") {
      assert.ok(
        decorativeHtml.includes('stroke-dasharray="1.8 3.96"'),
        "shaping dashed-circle must use 6-fold exact dasharray with zero seam fusion",
      );
    }

    if (status === "active") {
      assert.ok(
        decorativeHtml.includes("is-pulsing"),
        "active status mark should pulse by default",
      );
      assert.ok(decorativeHtml.includes("work-status-active-core"));
      const staticActiveHtml = renderToStaticMarkup(
        React.createElement(WorkStatusMark, { status, pulse: false }),
      );
      assert.equal(staticActiveHtml.includes("is-pulsing"), false);
    } else {
      assert.equal(decorativeHtml.includes("is-pulsing"), false);
    }

    // Extract inner <svg> markup to guarantee all 8 shapes are visually distinct in grayscale
    const svgMatch = /<svg[^>]*>([\s\S]*?)<\/svg>/.exec(decorativeHtml);
    assert.ok(svgMatch?.[1], `expected SVG body for ${status}`);
    glyphKinds.add(glyph);
    svgBodies.add(svgMatch[1]);

    // Non-decorative mode exposes role="img" and canonical Chinese aria-label on outer span (inner SVG stays aria-hidden)
    const accessibleHtml = renderToStaticMarkup(
      React.createElement(WorkStatusMark, { status, decorative: false }),
    );
    const outerSpanMatch = /^<span[^>]*>/.exec(accessibleHtml);
    assert.ok(outerSpanMatch?.[0], `expected outer <span> for ${status}`);
    assert.ok(outerSpanMatch[0].includes('role="img"'));
    assert.ok(
      outerSpanMatch[0].includes(`aria-label="${WORK_STATUS_LABEL[status]}"`),
      `expected aria-label="${WORK_STATUS_LABEL[status]}" for ${status}`,
    );
    assert.equal(outerSpanMatch[0].includes('aria-hidden="true"'), false);
  }

  assert.equal(glyphKinds.size, 9, "all 9 Work statuses must have unique glyph kinds");
  assert.equal(svgBodies.size, 9, "all 9 Work statuses must render distinct SVG shapes");
});

test("Canonical WORK_STATUS_LABEL is single source of truth across bridge-view-utils, ThreadHeader, and ToolCallCards", async () => {
  assert.deepEqual(WORK_STATUS_LABEL, {
    shaping: "立项",
    plan_review: "方案评审",
    ready: "待开始",
    active: "进行中",
    blocked: "阻塞",
    review: "待确认",
    done: "已完成",
    superseded: "已替换",
    composted: "已放弃",
  });
  assert.equal(BRIDGE_STATUS_LABEL, WORK_STATUS_LABEL);
  assert.equal(normalizeWorkStatus("  READY "), "ready");
  assert.equal(normalizeWorkStatus("unknown"), null);
  assert.equal(formatWorkStatusLabel("blocked"), "阻塞");
  assert.equal(formatWorkAccessibleLabel("重构图标", "review"), "重构图标 · 待确认");

  // Verify WorkStageDrawer, WorkGraphView, WorkLedgerView, WorkItemHomeView, and ThreadHeader adopt <WorkStatusMark />
  const bridge = createMockBridge("normal");
  const snap = await bridge.getSnapshot();
  const sampleWork = makeWorkRecord("review", "wrk_ssot_review");
  const stageDrawerHtml = renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
      React.createElement(WorkStageDrawer, {
        nodeId: "local",
        work: sampleWork,
        card: makeCard(sampleWork),
        allWorks: [sampleWork],
        hostWorkspaces: [],
        onQuickAction: async () => {},
        onRequestFriction: () => {},
        onMountWorkspace: async () => {},
        onInheritHeritage: async () => {},
        onOpenAsk: () => {},
      }),
    ),
  );
  assert.ok(stageDrawerHtml.includes('data-testid="work-stage-drawer"'));
  assert.ok(stageDrawerHtml.includes('data-work-status="review"'));
  assert.ok(stageDrawerHtml.includes('data-work-glyph="eye"'));
  assert.ok(stageDrawerHtml.includes('data-testid="work-stage-bar-drawer"'));
  assert.equal(stageDrawerHtml.includes("work-status-dot"), false);

  // Shaping WorkStageDrawer shows exact 6 mainline indicator nodes and truthful footer actions
  const shapingDrawerHtml = renderToStaticMarkup(
    React.createElement(
      MetisBridgeContext.Provider,
      { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
      React.createElement(WorkStageDrawer, {
        nodeId: "local",
        work: makeWorkRecord("shaping", "wrk_ssot_shaping"),
        card: makeCard(makeWorkRecord("shaping", "wrk_ssot_shaping")),
        allWorks: [],
        hostWorkspaces: [],
        onQuickAction: async () => {},
        onRequestFriction: () => {},
        onMountWorkspace: async () => {},
        onInheritHeritage: async () => {},
        onOpenAsk: () => {},
      }),
    ),
  );
  assert.ok(shapingDrawerHtml.includes(">提交方案评审<"));
  assert.ok(shapingDrawerHtml.includes('data-testid="work-stage-node-shaping"'));
  assert.ok(shapingDrawerHtml.includes('data-testid="work-stage-node-plan_review"'));
  assert.ok(shapingDrawerHtml.includes('data-testid="work-stage-node-done"'));
  assert.equal(shapingDrawerHtml.includes(">待审<"), false);

  const graph: WorkGraphResponse = {
    works: [makeWorkRecord("ready"), makeWorkRecord("blocked")],
    edges: [],
    readyFrontier: [
      {
        work: makeWorkRecord("ready"),
        computedScore: 80,
        downstreamBlocksCount: 1,
        staleDepsCount: 0,
      },
    ],
    mermaid: "flowchart LR\nA-->B",
  };
  const graphHtml = renderToStaticMarkup(
    React.createElement(WorkGraphView, {
      graph,
      loading: false,
      projectFilter: "",
      projects: ["metis"],
      includeTerminal: false,
      direction: "LR",
      onChangeProject: () => {},
      onToggleTerminal: () => {},
      onChangeDirection: () => {},
      onRefresh: () => {},
      onSelectWork: () => {},
    }),
  );
  assert.ok(graphHtml.includes('data-work-glyph="hollow-circle"'));
  assert.ok(graphHtml.includes('data-work-glyph="alert-circle"'));
  assert.ok(graphHtml.includes("阻塞"));
  assert.equal(graphHtml.includes("work-status-dot"), false);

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
          onAskMetis: () => {},
        }),
      ),
    ),
  );
  assert.ok(ledgerHtml.includes("work-status-mark"));
  assert.equal(ledgerHtml.includes("work-status-dot"), false);

  const homeHtml = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(
        MetisBridgeContext.Provider,
        { value: { bridge, snapshot: snap, theme: "dark", setTheme: () => {} } },
        React.createElement(WorkItemHomeView, {
          nodeId: "local",
          workId: "wrk_bridge_desktop",
          bridgeData: snap.workByNode!.local!.bridge!,
          allWorks: snap.workByNode!.local!.works!,
          sessions: snap.sessions,
          hostWorkspaces: [],
          installedPacks: snap.workByNode!.local!.bridge!.installedPacks,
          onBack: () => {},
          onSelectWork: () => {},
        }),
      ),
    ),
  );
  assert.ok(homeHtml.includes("work-status-mark"));
  assert.equal(homeHtml.includes("work-status-dot"), false);

  const session: SessionItem = snap.sessions[0]!;
  const { TopBar } = await import("../renderer/components/TopBar.tsx");
  const blockedWork = makeWorkRecord("blocked", "wrk_hdr_blocked");
  const snapWithBlockedWork: DesktopSnapshot = {
    ...snap,
    workByNode: {
      ...(snap.workByNode ?? {}),
      [session.hostId]: {
        status: "ready",
        works: [blockedWork],
        bridge: {
          ...(snap.workByNode?.[session.hostId]?.bridge ?? {}),
          sessionBindings: {
            ...(snap.workByNode?.[session.hostId]?.bridge?.sessionBindings ?? {}),
            [session.id]: blockedWork.id,
          },
          connectedClusters: [],
          standaloneWorks: [],
          pendingInteractions: [],
          recentAutonomousFeed: [],
          coordinatorSessions: {},
          installedPacks: [],
        } as unknown as NonNullable<NonNullable<DesktopSnapshot["workByNode"]>[string]>["bridge"],
      },
    },
  };
  const topBarHtml = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(
        MetisBridgeContext.Provider,
        {
          value: {
            bridge,
            snapshot: snapWithBlockedWork,
            theme: "dark",
            setTheme: () => {},
          },
        },
        React.createElement(TopBar, {
          snapshot: snapWithBlockedWork,
          activeSession: session,
          activeNodeId: session.hostId,
          canvasMode: "session",
          sidebarOpen: true,
          diffPanelOpen: false,
          terminalOpen: false,
          onToggleSidebar: () => {},
          onToggleDiffPanel: () => {},
          onToggleTerminal: () => {},
          onOpenCommandPalette: () => {},
          onSelectAttentionSession: () => {},
        }),
      ),
    ),
  );
  assert.ok(topBarHtml.includes('data-work-status="blocked"'));
  assert.ok(topBarHtml.includes("事项-blocked"));
});

test("MetisWorkCard preserves distinct tones for ready, review, blocked, active, and done", async () => {
  // MetisWorkCard renders <WorkStatusMark /> + distinct is-work-* tones (never green tool-micro-dot for ready/review/blocked!)
  const listTool: ToolCallItem = {
    id: "tc_work_list",
    name: "mcp_metis-work_work_query",
    mcpServer: "metis-work",
    mcpTool: "work_query",
    toolKind: "mcp",
    status: "done",
    durationMs: 12,
    inputPreview: '{"op":"list"}',
    outputPreview: JSON.stringify({
      works: [
        { id: "wrk_1", title: "Ready Item", status: "ready" },
        { id: "wrk_2", title: "Review Item", status: "review" },
        { id: "wrk_3", title: "Blocked Item", status: "blocked" },
        { id: "wrk_4", title: "Done Item", status: "done" },
        { id: "wrk_5", title: "Custom Item", status: "custom_ext" },
      ],
    }),
  };
  const workCardHtml = renderToStaticMarkup(
    React.createElement(MetisWorkCard, {
      tool: listTool,
      isExpanded: true,
      onToggle: () => {},
    }),
  );
  assert.ok(workCardHtml.includes("tool-metis-status-text is-work-ready"));
  assert.ok(workCardHtml.includes("tool-metis-status-text is-work-review"));
  assert.ok(workCardHtml.includes("tool-metis-status-text is-work-blocked"));
  assert.ok(workCardHtml.includes("tool-metis-status-text is-work-done"));
  assert.ok(workCardHtml.includes("tool-metis-status-text is-muted"));
  assert.ok(workCardHtml.includes(">custom_ext<"));
  assert.ok(workCardHtml.includes('data-work-glyph="hollow-circle"'));
  assert.ok(workCardHtml.includes('data-work-glyph="eye"'));
  assert.ok(workCardHtml.includes('data-work-glyph="alert-circle"'));
  assert.ok(workCardHtml.includes('data-work-glyph="filled-check"'));
  assert.ok(workCardHtml.includes(">阻塞<"));
  assert.ok(workCardHtml.includes(">待开始<"));
  assert.ok(workCardHtml.includes(">待确认<"));
  // Only the unrecognized custom_ext row falls back to tool-micro-dot; known Work statuses never do
  assert.equal(
    (workCardHtml.match(/tool-micro-dot is-done/g) ?? []).length,
    1,
    "Only unrecognized custom status may fall back to tool-micro-dot; all known Work statuses must use <WorkStatusMark />",
  );

  // Single work detail also renders <WorkStatusMark /> + distinct is-work-* tone
  const detailTool: ToolCallItem = {
    id: "tc_work_show",
    name: "mcp_metis-work_work_query",
    mcpServer: "metis-work",
    mcpTool: "work_query",
    toolKind: "mcp",
    status: "done",
    durationMs: 9,
    inputPreview: '{"op":"show","id":"wrk_3"}',
    outputPreview: JSON.stringify({
      work: {
        id: "wrk_3",
        title: "Blocked Detail",
        status: "blocked",
        summary: "Waiting on schema approval",
      },
    }),
  };
  const detailHtml = renderToStaticMarkup(
    React.createElement(MetisWorkCard, {
      tool: detailTool,
      isExpanded: true,
      onToggle: () => {},
    }),
  );
  assert.ok(detailHtml.includes("tool-metis-status-text is-work-blocked"));
  assert.ok(detailHtml.includes('data-work-glyph="alert-circle"'));
  assert.ok(detailHtml.includes(">阻塞<"));
});

test("CSS contract: tokens.css defines --metis-work-* across all 6 variants with wide OKLCH hue separation and work-view.css styles all status surfaces without 999px pill spam", () => {
  const tokensCss = readFileSync(
    fileURLToPath(new URL("../renderer/styles/tokens.css", import.meta.url)),
    "utf8",
  );
  const workViewCss = readFileSync(
    fileURLToPath(new URL("../renderer/styles/work-view.css", import.meta.url)),
    "utf8",
  );
  const sidebarCss = readFileSync(
    fileURLToPath(new URL("../renderer/styles/sidebar.css", import.meta.url)),
    "utf8",
  );
  const workOsShellCss = readFileSync(
    fileURLToPath(
      new URL("../renderer/styles/work-os-shell.css", import.meta.url),
    ),
    "utf8",
  );
  const streamCss = readFileSync(
    fileURLToPath(new URL("../renderer/styles/stream.css", import.meta.url)),
    "utf8",
  );

  // Extract the 6 atmosphere × theme palette sections by their comment markers
  const paletteMarkers = [
    "Dedicated Work Status OKLCH Palette (Stone Dark",
    "Dedicated Work Status OKLCH Palette (Slate Dark)",
    "Dedicated Work Status OKLCH Palette (Dusk Dark)",
    "Dedicated Work Status OKLCH Palette (Stone Light)",
    "Dedicated Work Status OKLCH Palette (Slate Light)",
    "Dedicated Work Status OKLCH Palette (Dusk Light)",
  ];
  const requiredTokens = [
    "--metis-work-shaping",
    "--metis-work-ready",
    "--metis-work-active",
    "--metis-work-review",
    "--metis-work-blocked",
    "--metis-work-done",
    "--metis-work-superseded",
    "--metis-work-composted",
  ];

  for (const marker of paletteMarkers) {
    const start = tokensCss.indexOf(marker);
    assert.ok(start >= 0, `tokens.css missing section: ${marker}`);
    const block = tokensCss.slice(start, start + 520);
    for (const tok of requiredTokens) {
      assert.ok(block.includes(`${tok}:`), `${marker} missing ${tok}`);
    }
    const readyHue = parseOklchHue(block, "--metis-work-ready");
    const doneHue = parseOklchHue(block, "--metis-work-done");
    const reviewHue = parseOklchHue(block, "--metis-work-review");
    const blockedHue = parseOklchHue(block, "--metis-work-blocked");
    const activeHue = parseOklchHue(block, "--metis-work-active");

    assert.ok(
      angularHueDistance(readyHue, doneHue) >= 80,
      `${marker}: ready (${readyHue}°) and done (${doneHue}°) must be >= 80° apart`,
    );
    assert.ok(
      angularHueDistance(reviewHue, blockedHue) >= 55,
      `${marker}: review (${reviewHue}°) and blocked (${blockedHue}°) must be >= 55° apart`,
    );
    assert.ok(
      angularHueDistance(reviewHue, activeHue) >= 90,
      `${marker}: review (${reviewHue}°) and active (${activeHue}°) must be >= 90° apart`,
    );
    assert.ok(
      angularHueDistance(blockedHue, activeHue) >= 45,
      `${marker}: blocked (${blockedHue}°) and active (${activeHue}°) must be >= 45° apart`,
    );
  }

  // work-view.css contract: dual-coded mark, reduced-motion, bridge-pill-status/bridge-chain-node status modifiers, no dead .bridge-svg-dot, no 999px capsule spam
  for (const status of WORK_STATUS_VALUES) {
    assert.ok(workViewCss.includes(`.work-status-mark.status-${status}`));
  }
  for (const status of ["ready", "active", "review", "blocked", "done"]) {
    assert.ok(workViewCss.includes(`.bridge-pill-status.status-${status}`));
    assert.ok(workViewCss.includes(`.bridge-chain-node.status-${status}`));
    assert.ok(workViewCss.includes(`.work-micro-tag.status-${status}`));
    assert.ok(streamCss.includes(`.tool-metis-status-text.is-work-${status}`));
  }
  assert.equal(
    workViewCss.includes(".bridge-svg-dot"),
    false,
    "dead .bridge-svg-dot CSS must be removed",
  );
  assert.equal(
    workViewCss.includes(".work-status-dot"),
    false,
    "dead .work-status-dot CSS must be removed",
  );
  const chainHover = /\.bridge-chain-node:hover\s*\{([^}]*)\}/.exec(workViewCss);
  assert.ok(chainHover?.[1], "missing .bridge-chain-node:hover CSS rule");
  assert.equal(
    /\bborder-color\s*:/.test(chainHover[1]),
    false,
    ".bridge-chain-node:hover must not clobber semantic border-left-color",
  );
  assert.ok(
    workViewCss.includes(
      "@media (prefers-reduced-motion: reduce)",
    ) &&
      workViewCss.includes(
        ".work-status-mark.status-active.is-pulsing .work-status-active-core",
      ),
    "active pulse must respect prefers-reduced-motion",
  );
  for (const selector of [
    ".work-micro-tag",
    ".bridge-pill-status",
    ".bridge-chain-node",
  ]) {
    const m = new RegExp(`\\${selector}\\s*\\{([^}]*)\\}`).exec(workViewCss);
    assert.ok(m?.[1], `missing ${selector} CSS rule`);
    assert.equal(
      m[1].includes("999px"),
      false,
      `${selector} must not use 999px capsule spam`,
    );
  }

  assert.ok(sidebarCss.includes(".sidebar-work-row.is-done"));
  assert.ok(sidebarCss.includes(".sidebar-done-works-toggle"));
  assert.ok(workOsShellCss.includes(".metis-summon-orb"));
  assert.ok(workOsShellCss.includes(".ledger-shell"));
  assert.ok(workOsShellCss.includes("@keyframes metis-chief-pulse"));
  assert.ok(workOsShellCss.includes("@media (prefers-reduced-motion: reduce)"));
});
