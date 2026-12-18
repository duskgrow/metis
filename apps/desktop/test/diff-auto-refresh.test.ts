import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import type {
  DiffFileEntry,
  TurnSubagentChangeRef,
  WorkspaceGitStatus,
} from "../renderer/bridge/types.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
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
  areDiffSummariesEquivalent,
  buildDiffQueryOpts,
  checkTurnRevisionInvalidation,
  computeGitStatusFingerprint,
  createDiffCacheStore,
  findDiffFileByKeyOrPath,
  getDiffFileEntryKey,
  getDiffFileSourceBadge,
  planDiffSummaryReconciliation,
  recordWorkingTreeSignal,
  shouldRevalidateAfterFingerprintProbe,
  shouldRevalidateOnActivate,
  stepDiffFilePath,
} = await import("../renderer/components/DiffView.tsx");

function makeDiffFile(overrides: Partial<DiffFileEntry> = {}): DiffFileEntry {
  return {
    path: "src/app.ts",
    status: "modified",
    added: 3,
    removed: 1,
    hunksLoaded: false,
    hunks: [],
    ...overrides,
  };
}

function makeGitStatus(
  overrides: Partial<WorkspaceGitStatus> = {},
): WorkspaceGitStatus {
  return {
    cwd: "/home/dev/metis",
    pathExists: true,
    isGitRepo: true,
    isWorktree: false,
    branch: "main",
    detached: false,
    headSha: "abc1234",
    dirtyCount: 2,
    stagedCount: 1,
    unstagedCount: 1,
    untrackedCount: 0,
    refreshedAt: 1_700_000_000_000,
    ...overrides,
  };
}

test("working-tree signals mark stale when hidden/turn-mode and schedule revalidate when active", () => {
  const store = createDiffCacheStore();
  const wtKey = "local::metis::s-1::/repo::working-tree::";

  // First signal records baseline without triggering extra fetch
  assert.equal(
    recordWorkingTreeSignal(store, {
      workingTreeSummaryKey: wtKey,
      active: false,
      effectiveMode: "working-tree",
      diffRevision: 1,
      gitStatusFingerprint: "sha1|main|0|0|0|0|100",
      latestTurnSeq: 1,
    }),
    "noop",
  );
  assert.equal(store.staleWorkingTreeKeys.has(wtKey), false);

  // While hidden (active === false), diffRevision bump marks stale and does NOT fetch
  assert.equal(
    recordWorkingTreeSignal(store, {
      workingTreeSummaryKey: wtKey,
      active: false,
      effectiveMode: "working-tree",
      diffRevision: 2,
      gitStatusFingerprint: "sha1|main|0|0|0|0|100",
      latestTurnSeq: 1,
    }),
    "mark-stale",
  );
  assert.equal(store.staleWorkingTreeKeys.has(wtKey), true);
  assert.equal(
    shouldRevalidateOnActivate(store, {
      summaryKey: wtKey,
      effectiveMode: "working-tree",
    }),
    true,
  );

  // While visible in turn mode, gitStatusFingerprint bump marks working-tree stale without fetching
  store.staleWorkingTreeKeys.clear();
  assert.equal(
    recordWorkingTreeSignal(store, {
      workingTreeSummaryKey: wtKey,
      active: true,
      effectiveMode: "turn",
      diffRevision: 2,
      gitStatusFingerprint: "sha1|main|1|0|1|0|200",
      latestTurnSeq: 1,
    }),
    "mark-stale",
  );
  assert.equal(store.staleWorkingTreeKeys.has(wtKey), true);

  // While active in working-tree mode, latestTurnSeq advancing schedules debounced revalidation
  assert.equal(
    recordWorkingTreeSignal(store, {
      workingTreeSummaryKey: wtKey,
      active: true,
      effectiveMode: "working-tree",
      diffRevision: 2,
      gitStatusFingerprint: "sha1|main|1|0|1|0|200",
      latestTurnSeq: 2,
    }),
    "schedule-revalidate",
  );
  assert.equal(store.staleWorkingTreeKeys.has(wtKey), false);

  // Duplicate signal with no change is a no-op
  assert.equal(
    recordWorkingTreeSignal(store, {
      workingTreeSummaryKey: wtKey,
      active: true,
      effectiveMode: "working-tree",
      diffRevision: 2,
      gitStatusFingerprint: "sha1|main|1|0|1|0|200",
      latestTurnSeq: 2,
    }),
    "noop",
  );
});

test("fingerprint probe skips refetch when unchanged and triggers revalidation when changed", () => {
  const cached = {
    scope: "working-tree" as const,
    baseSha: "abc1234",
    isGitRepo: true,
    fingerprint: "fp-v1",
    files: [makeDiffFile({ path: "src/a.ts", added: 2, removed: 0 })],
  };

  // Unchanged fingerprint -> skip
  assert.equal(
    shouldRevalidateAfterFingerprintProbe(cached, {
      scope: "working-tree",
      baseSha: "abc1234",
      isGitRepo: true,
      fingerprint: "fp-v1",
      fingerprintOnly: true,
      files: [],
    }),
    false,
  );

  // Changed fingerprint -> revalidate
  assert.equal(
    shouldRevalidateAfterFingerprintProbe(cached, {
      scope: "working-tree",
      baseSha: "abc1234",
      isGitRepo: true,
      fingerprint: "fp-v2",
      fingerprintOnly: true,
      files: [],
    }),
    true,
  );

  // Cached summary lacked fingerprint, probe has one -> revalidate
  assert.equal(
    shouldRevalidateAfterFingerprintProbe(
      { ...cached, fingerprint: undefined },
      {
        scope: "working-tree",
        baseSha: "abc1234",
        isGitRepo: true,
        fingerprint: "fp-v1",
        fingerprintOnly: true,
        files: [],
      },
    ),
    true,
  );

  // Legacy server returning full files without fingerprintOnly
  assert.equal(
    shouldRevalidateAfterFingerprintProbe(
      { ...cached, fingerprint: undefined },
      {
        scope: "working-tree",
        baseSha: "abc1234",
        isGitRepo: true,
        files: [makeDiffFile({ path: "src/a.ts", added: 2, removed: 0 })],
      },
    ),
    false,
  );
  assert.equal(
    shouldRevalidateAfterFingerprintProbe(
      { ...cached, fingerprint: undefined },
      {
        scope: "working-tree",
        baseSha: "abc1234",
        isGitRepo: true,
        files: [
          makeDiffFile({ path: "src/a.ts", added: 2, removed: 0 }),
          makeDiffFile({ path: "src/b.ts", added: 5, removed: 0 }),
        ],
      },
    ),
    true,
  );
});

test("planDiffSummaryReconciliation skips identical summaries, invalidates changed details, and preserves selection", () => {
  const summaryKey = "local::metis::s-1::/repo::working-tree::";
  const prevSummary = {
    scope: "working-tree" as const,
    baseSha: "abc1234",
    isGitRepo: true,
    fingerprint: "fp-1",
    files: [
      makeDiffFile({ path: "src/a.ts", added: 3, removed: 1 }),
      makeDiffFile({ path: "src/b.ts", added: 1, removed: 0 }),
    ],
  };

  // Identical summary -> skipped with zero invalidation
  const identicalPlan = planDiffSummaryReconciliation({
    summaryKey,
    prevSummary,
    nextSummary: {
      ...prevSummary,
      files: prevSummary.files.map((f) => ({ ...f })),
    },
    selectedKey: "src/a.ts",
    cachedDetailKeys: [`${summaryKey}::src/a.ts`, `${summaryKey}::src/b.ts`],
  });
  assert.equal(identicalPlan.skipped, true);
  assert.deepEqual(identicalPlan.invalidatedDetailKeys, []);
  assert.equal(identicalPlan.nextSelectedKey, "src/a.ts");
  assert.equal(identicalPlan.shouldRefetchSelectedDetail, false);
  assert.equal(areDiffSummariesEquivalent(prevSummary, prevSummary), true);

  // Fingerprint changed while src/a.ts remains selected -> keep selection and silently refetch detail
  const updatedPlan = planDiffSummaryReconciliation({
    summaryKey,
    prevSummary,
    nextSummary: {
      scope: "working-tree",
      baseSha: "abc1234",
      isGitRepo: true,
      fingerprint: "fp-2",
      files: [
        makeDiffFile({ path: "src/a.ts", added: 3, removed: 1 }),
        makeDiffFile({ path: "src/c.ts", added: 7, removed: 0 }),
      ],
    },
    selectedKey: "src/a.ts",
    cachedDetailKeys: [`${summaryKey}::src/a.ts`, `${summaryKey}::src/b.ts`],
  });
  assert.equal(updatedPlan.skipped, false);
  assert.equal(updatedPlan.nextSelectedKey, "src/a.ts");
  assert.equal(updatedPlan.shouldRefetchSelectedDetail, true);
  assert.deepEqual(updatedPlan.invalidatedDetailKeys.sort(), [
    `${summaryKey}::src/a.ts`,
    `${summaryKey}::src/b.ts`,
  ]);

  // Selected file disappeared -> nextSelectedKey becomes null
  const removedSelectionPlan = planDiffSummaryReconciliation({
    summaryKey,
    prevSummary,
    nextSummary: {
      scope: "working-tree",
      baseSha: "abc1234",
      isGitRepo: true,
      fingerprint: "fp-3",
      files: [makeDiffFile({ path: "src/b.ts", added: 1, removed: 0 })],
    },
    selectedKey: "src/a.ts",
    cachedDetailKeys: [`${summaryKey}::src/a.ts`],
  });
  assert.equal(removedSelectionPlan.skipped, false);
  assert.equal(removedSelectionPlan.nextSelectedKey, null);
  assert.equal(removedSelectionPlan.shouldRefetchSelectedDetail, false);
});

test("entryKey disambiguates identical relative paths between parent and isolated-worktree subagent", () => {
  const parentFile = makeDiffFile({
    path: "src/shared.ts",
    entryKey: "parent::src/shared.ts",
    added: 4,
    removed: 1,
  });
  const subagentWorktreeFile = makeDiffFile({
    path: "src/shared.ts",
    entryKey: "sub-1::src/shared.ts",
    sourceSessionId: "sub-1",
    sourceLabel: "worker-a",
    sourceCwd: "/tmp/wt/worker-a",
    sourceTurnSeq: 9,
    sourceFileIndex: 0,
    isolatedCwd: true,
    added: 10,
    removed: 2,
  });
  const subagentSharedCwdFile = makeDiffFile({
    path: "src/other.ts",
    entryKey: "sub-2::src/other.ts",
    sourceSessionId: "sub-2",
    sourceLabel: "reviewer",
    isolatedCwd: false,
  });

  const list = [parentFile, subagentWorktreeFile, subagentSharedCwdFile];

  assert.equal(getDiffFileEntryKey(parentFile), "parent::src/shared.ts");
  assert.equal(
    getDiffFileEntryKey(subagentWorktreeFile),
    "sub-1::src/shared.ts",
  );

  // Exact entryKey lookup picks the right instance without colliding
  assert.equal(
    findDiffFileByKeyOrPath(list, "sub-1::src/shared.ts")?.sourceSessionId,
    "sub-1",
  );
  assert.equal(
    findDiffFileByKeyOrPath(list, "parent::src/shared.ts")?.sourceSessionId,
    undefined,
  );
  // Plain path fallback still resolves gracefully (e.g. deep-link from DeliverablesCard)
  assert.equal(
    findDiffFileByKeyOrPath(list, "src/shared.ts")?.entryKey,
    "parent::src/shared.ts",
  );

  // Keyboard stepping walks both identical-path entries distinctly
  assert.equal(
    stepDiffFilePath(list, "parent::src/shared.ts", "next"),
    "sub-1::src/shared.ts",
  );
  assert.equal(
    stepDiffFilePath(list, "sub-1::src/shared.ts", "next"),
    "sub-2::src/other.ts",
  );
  assert.equal(
    stepDiffFilePath(list, "sub-1::src/shared.ts", "prev"),
    "parent::src/shared.ts",
  );

  // Attribution badges
  assert.equal(getDiffFileSourceBadge(parentFile), null);
  assert.deepEqual(getDiffFileSourceBadge(subagentWorktreeFile), {
    kind: "worktree",
    text: "Worktree · worker-a",
    title: "Worktree · worker-a — /tmp/wt/worker-a",
  });
  assert.deepEqual(getDiffFileSourceBadge(subagentSharedCwdFile), {
    kind: "subagent",
    text: "子代理 · reviewer",
    title: "子代理 · reviewer",
  });

  // Turn query options carry subagentTurns and source routing metadata
  const subagentTurns: TurnSubagentChangeRef[] = [
    {
      sessionId: "sub-1",
      seq: 9,
      label: "worker-a",
      cwd: "/tmp/wt/worker-a",
    },
  ];
  const turnDetailOpts = buildDiffQueryOpts({
    hostId: "local",
    sessionId: "parent-1",
    mode: "turn",
    turnSeq: 4,
    path: subagentWorktreeFile.path,
    subagentTurns,
    sourceSessionId: subagentWorktreeFile.sourceSessionId,
    sourceTurnSeq: subagentWorktreeFile.sourceTurnSeq,
    sourceFileIndex: subagentWorktreeFile.sourceFileIndex,
  });
  assert.deepEqual(turnDetailOpts, {
    hostId: "local",
    sessionId: "parent-1",
    mode: "turn",
    seq: 4,
    path: "src/shared.ts",
    subagentTurns,
    sourceSessionId: "sub-1",
    sourceTurnSeq: 9,
    sourceFileIndex: 0,
  });

  // Working-tree fingerprintOnly query options
  const fpOpts = buildDiffQueryOpts({
    hostId: "local",
    sessionId: "parent-1",
    cwd: "/repo",
    mode: "working-tree",
    fingerprintOnly: true,
  });
  assert.deepEqual(fpOpts, {
    hostId: "local",
    sessionId: "parent-1",
    cwd: "/repo",
    mode: "working-tree",
    fingerprintOnly: true,
  });
});

test("turn revision bump invalidates turn cache when hidden and revalidates immediately when active", () => {
  const store = createDiffCacheStore();
  const turnKey = "local::metis::s-1::/repo::turn::12";
  store.summaryCache.set(turnKey, {
    scope: "turn",
    turn: 2,
    turnSeq: 12,
    files: [makeDiffFile()],
  });
  store.fileDetailCache.set(`${turnKey}::src/app.ts`, makeDiffFile());

  // First observation stores baseline revision without invalidating
  assert.equal(
    checkTurnRevisionInvalidation(store, {
      turnSummaryKey: turnKey,
      revision: 1,
      active: true,
    }),
    "noop",
  );
  assert.equal(store.summaryCache.has(turnKey), true);

  // Same revision is a no-op
  assert.equal(
    checkTurnRevisionInvalidation(store, {
      turnSummaryKey: turnKey,
      revision: 1,
      active: true,
    }),
    "noop",
  );

  // Revision bump while active triggers immediate silent revalidation (keeps cache visible until fresh arrives)
  assert.equal(
    checkTurnRevisionInvalidation(store, {
      turnSummaryKey: turnKey,
      revision: 2,
      active: true,
    }),
    "revalidate-now",
  );
  assert.equal(store.summaryCache.has(turnKey), true);

  // Revision bump while hidden invalidates cached summary/details and marks turn key stale
  assert.equal(
    checkTurnRevisionInvalidation(store, {
      turnSummaryKey: turnKey,
      revision: 3,
      active: false,
    }),
    "mark-stale",
  );
  assert.equal(store.summaryCache.has(turnKey), false);
  assert.equal(store.fileDetailCache.has(`${turnKey}::src/app.ts`), false);
  assert.equal(store.staleTurnKeys.has(turnKey), true);
  assert.equal(
    shouldRevalidateOnActivate(store, {
      summaryKey: turnKey,
      effectiveMode: "turn",
    }),
    true,
  );
});

test("computeGitStatusFingerprint changes whenever relevant git status fields change", () => {
  assert.equal(computeGitStatusFingerprint(undefined), undefined);
  assert.equal(computeGitStatusFingerprint(null), undefined);

  const base = makeGitStatus();
  const baseFp = computeGitStatusFingerprint(base);
  assert.equal(typeof baseFp, "string");
  assert.equal(computeGitStatusFingerprint({ ...base }), baseFp);

  assert.notEqual(
    computeGitStatusFingerprint({ ...base, headSha: "def5678" }),
    baseFp,
  );
  assert.notEqual(
    computeGitStatusFingerprint({ ...base, branch: "feat/x" }),
    baseFp,
  );
  assert.notEqual(
    computeGitStatusFingerprint({ ...base, dirtyCount: 3 }),
    baseFp,
  );
  assert.notEqual(
    computeGitStatusFingerprint({ ...base, stagedCount: 2 }),
    baseFp,
  );
  assert.notEqual(
    computeGitStatusFingerprint({ ...base, unstagedCount: 0 }),
    baseFp,
  );
  assert.notEqual(
    computeGitStatusFingerprint({ ...base, untrackedCount: 1 }),
    baseFp,
  );
  assert.notEqual(
    computeGitStatusFingerprint({ ...base, refreshedAt: 1_700_000_005_000 }),
    baseFp,
  );
});
