import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { SessionItem } from "../renderer/bridge/types.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z]+$/i.test(specifier) &&
      context.parentURL?.includes("/renderer/bridge/")
    ) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) {
        return {
          url: pathToFileURL(fileURLToPath(candidate)).href,
          shortCircuit: true,
        };
      }
    }
    return nextResolve(specifier, context);
  },
});

const { buildInitialLiveSnapshot, mergeNodeSessions } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const {
  clearSessionUnreadOnSelect,
  diffRevisionKey,
} = await import("../renderer/bridge/dsh-normalizers.ts");
const { createElectronExtraActions } = await import(
  "../renderer/bridge/electron-actions.ts"
);
const { createMockBridge } = await import(
  "../renderer/bridge/mock-bridge.ts"
);

function makeSession(
  id: string,
  patch: Partial<SessionItem> = {},
): SessionItem {
  return {
    id,
    title: id,
    hostId: "local",
    hostName: "local",
    isRemote: false,
    project: "metis",
    cwd: "/repo/metis",
    branch: "main",
    status: "idle",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    updatedAtMs: 1000,
    telemetry: {
      hostName: "local",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: "",
    },
    ...patch,
  };
}

test("mergeNodeSessions preserves turnChanges, marks non-active running -> idle as unread, bumps diffRevisionByCwd, and never marks initial load or active session unread", () => {
  const state = buildInitialLiveSnapshot();
  state.activeSessionId = "s-active";
  const revKey = diffRevisionKey("local", "/repo/metis");

  // 1. Initial load (prev undefined) must NEVER set unread=true
  const initial = mergeNodeSessions(
    [],
    "local",
    [
      makeSession("s-active", { status: "running", updatedAtMs: 1000 }),
      makeSession("s-bg", { status: "running", updatedAtMs: 1000 }),
      makeSession("s-idle-init", { status: "idle", updatedAtMs: 1000 }),
      makeSession("s-aborted", { status: "running", updatedAtMs: 1000 }),
    ],
    state,
    { now: () => 2000 },
  );
  for (const s of initial) {
    assert.equal(s.unread, false);
  }
  assert.equal(state.diffRevisionByCwd?.[revKey] ?? 0, 0);

  // Attach turnChanges (including subagentTurns + revision) onto s-bg before re-hydration
  const bgPrev = initial.find((s) => s.id === "s-bg")!;
  bgPrev.turnChanges = [
    {
      seq: 12,
      turn: 1,
      revision: 2,
      subagentTurns: [
        { sessionId: "s-sub-1", seq: 4, label: "Worker 1", cwd: "/repo/wt-1" },
      ],
    },
  ];

  // 2. Subsequent hydration: s-active, s-bg, and s-aborted transition running -> idle
  const abortingSessions = new Map<string, number>([["s-aborted", 9999]]);
  const merged = mergeNodeSessions(
    initial,
    "local",
    [
      makeSession("s-active", { status: "idle", updatedAtMs: 1000 }),
      makeSession("s-bg", { status: "idle", updatedAtMs: 1000 }),
      makeSession("s-idle-init", { status: "idle", updatedAtMs: 1000 }),
      makeSession("s-aborted", { status: "idle", updatedAtMs: 1000 }),
    ],
    state,
    { abortingSessions, now: () => 5000 },
  );

  const nextActive = merged.find((s) => s.id === "s-active")!;
  const nextBg = merged.find((s) => s.id === "s-bg")!;
  const nextIdle = merged.find((s) => s.id === "s-idle-init")!;
  const nextAborted = merged.find((s) => s.id === "s-aborted")!;

  assert.equal(nextActive.unread, false);
  assert.equal(nextBg.unread, true);
  assert.equal(nextBg.updatedAtMs, 5000);
  assert.equal(nextIdle.unread, false);
  assert.equal(nextAborted.unread, false);

  // turnChanges (with subagentTurns + revision) must be preserved when incoming omits it
  assert.deepEqual(nextBg.turnChanges, [
    {
      seq: 12,
      turn: 1,
      revision: 2,
      subagentTurns: [
        { sessionId: "s-sub-1", seq: 4, label: "Worker 1", cwd: "/repo/wt-1" },
      ],
    },
  ]);

  // diffRevisionByCwd bumped for s-active and s-bg transitions (not s-aborted or s-idle-init)
  assert.equal(state.diffRevisionByCwd?.[revKey], 2);

  // 3. Subsequent idle -> idle hydration preserves existing unread=true
  const mergedAgain = mergeNodeSessions(
    merged,
    "local",
    [
      makeSession("s-active", { status: "idle", updatedAtMs: 5000 }),
      makeSession("s-bg", { status: "idle", updatedAtMs: 5000 }),
    ],
    state,
    { now: () => 6000 },
  );
  assert.equal(mergedAgain.find((s) => s.id === "s-bg")?.unread, true);
});

test("clearSessionUnreadOnSelect clears parent unread and idle subagent descendants while leaving busy descendants untouched", () => {
  const parent = makeSession("s-root", { status: "idle", unread: true });
  const idleChild = makeSession("s-child-idle", {
    origin: "subagent",
    parentSessionId: "s-root",
    status: "idle",
    unread: true,
  });
  const nestedIdleGrandchild = makeSession("s-grandchild-idle", {
    origin: "subagent",
    parentSessionId: "s-child-idle",
    status: "idle",
    unread: true,
  });
  const runningChild = makeSession("s-child-run", {
    origin: "subagent",
    parentSessionId: "s-root",
    status: "running",
    unread: true,
  });
  const approvalChild = makeSession("s-child-ap", {
    origin: "subagent",
    parentSessionId: "s-root",
    status: "approval",
    unread: true,
  });
  const unrelated = makeSession("s-other", { status: "idle", unread: true });

  const sessions = [
    parent,
    idleChild,
    nestedIdleGrandchild,
    runningChild,
    approvalChild,
    unrelated,
  ];
  clearSessionUnreadOnSelect(sessions, parent);

  assert.equal(parent.unread, false);
  assert.equal(idleChild.unread, false);
  assert.equal(nestedIdleGrandchild.unread, false);
  assert.equal(runningChild.unread, true);
  assert.equal(approvalChild.unread, true);
  assert.equal(unrelated.unread, true);
});

test("getWorkspaceDiff forwards fingerprintOnly, subagentTurns (including fallback from turnChanges), and source attribution fields (Electron & Mock)", async () => {
  const state = buildInitialLiveSnapshot();
  state.activeSessionId = "s-parent";
  state.sessions = [
    makeSession("s-parent", {
      cwd: "/repo/metis",
      turnChanges: [
        {
          seq: 15,
          turn: 1,
          revision: 1,
          subagentTurns: [
            { sessionId: "s-sub-1", seq: 4, label: "Worker 1", cwd: "/repo/wt-1" },
          ],
        },
      ],
    }),
  ];

  let capturedReq: Record<string, unknown> | undefined;
  const actions = createElectronExtraActions({
    api: {
      workspace: {
        diff: async (req) => {
          capturedReq = req as Record<string, unknown>;
          return {
            ok: true,
            data: {
              scope: req.mode ?? "working-tree",
              isGitRepo: true,
              fingerprint: "fp-1",
              fingerprintOnly: Boolean((req as Record<string, unknown>).fingerprintOnly),
              files: [],
            },
          };
        },
        files: async () => ({ ok: true, data: [] }),
        readFile: async () => ({ ok: true, data: "" }),
      },
    },
    state,
    emit: () => {},
    recordError: () => {},
    applyCoordinator: () => {},
    hydrateAndSync: async () => {},
    refreshLiveState: async () => {},
  });

  // 1. fingerprintOnly working-tree probe
  const fpRes = await actions.getWorkspaceDiff("local", "metis", {
    fingerprintOnly: true,
  });
  assert.equal(capturedReq?.fingerprintOnly, true);
  assert.equal(fpRes.fingerprint, "fp-1");
  assert.equal(fpRes.fingerprintOnly, true);

  // 2. Turn diff auto-forwards subagentTurns from matched session.turnChanges + parent cwd
  await actions.getWorkspaceDiff("local", "metis", {
    sessionId: "s-parent",
    mode: "turn",
    seq: 15,
    sourceSessionId: "s-sub-1",
    sourceTurnSeq: 4,
    sourceFileIndex: 0,
  });
  assert.deepEqual(capturedReq?.subagentTurns, [
    { sessionId: "s-sub-1", seq: 4, label: "Worker 1", cwd: "/repo/wt-1" },
  ]);
  assert.equal(capturedReq?.cwd, "/repo/metis");
  assert.equal(capturedReq?.sourceSessionId, "s-sub-1");
  assert.equal(capturedReq?.sourceTurnSeq, 4);
  assert.equal(capturedReq?.sourceFileIndex, 0);

  // 3. Mock bridge initializes diffRevisionByCwd and supports fingerprintOnly
  const mock = createMockBridge("normal");
  const mockSnap = await mock.getSnapshot();
  assert.deepEqual(mockSnap.diffRevisionByCwd, {});
  const mockFp = await mock.getWorkspaceDiff("local", "metis", {
    fingerprintOnly: true,
  });
  assert.equal(mockFp.fingerprintOnly, true);
  assert.ok(typeof mockFp.fingerprint === "string" && mockFp.fingerprint.length > 0);
});
