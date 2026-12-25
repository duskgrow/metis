import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React, { act } from "react";
import ts from "typescript";
import type {
  DiffFileEntry,
  RendererBridge,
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
  buildDiffSummaryKey,
  buildTurnSummaryKey,
  buildWorkingTreeSummaryKey,
  checkTurnRevisionInvalidation,
  computeGitStatusFingerprint,
  createDiffCacheStore,
  DiffView,
  findDiffFileByKeyOrPath,
  getDiffFileEntryKey,
  getDiffFileSourceBadge,
  planDiffSummaryReconciliation,
  recordWorkingTreeSignal,
  shouldRevalidateAfterFingerprintProbe,
  shouldRevalidateOnActivate,
  stepDiffFilePath,
} = await import("../renderer/components/DiffView.tsx");
const { MetisBridgeContext } = await import("../renderer/bridge/context.tsx");
const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);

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

test("working-tree summary key is normalized by (hostId, cwd) while turn mode stays bound to (sessionId, turnSeq)", () => {
  const wtA = buildWorkingTreeSummaryKey({
    nodeId: "local",
    cwd: "/home/dev/metis/",
    sessionId: "s-1",
  });
  const wtB = buildWorkingTreeSummaryKey({
    nodeId: "local",
    cwd: "/home/dev/metis",
    sessionId: "s-2",
  });
  const wtSessionless = buildDiffSummaryKey({
    mode: "working-tree",
    nodeId: "local",
    cwd: "/home/dev/metis",
    sessionId: "",
  });
  assert.equal(wtA, "local::wt::/home/dev/metis");
  assert.equal(wtB, wtA);
  assert.equal(wtSessionless, wtA);

  const turnS1 = buildDiffSummaryKey({
    mode: "turn",
    nodeId: "local",
    cwd: "/home/dev/metis",
    sessionId: "s-1",
    turnSeq: 5,
  });
  const turnS2 = buildTurnSummaryKey({
    nodeId: "local",
    sessionId: "s-2",
    turnSeq: 5,
  });
  assert.equal(turnS1, "local::turn::s-1::5");
  assert.equal(turnS2, "local::turn::s-2::5");
  assert.notEqual(turnS1, turnS2);
});

test("DiffView preserves selectedPath & detailState across same-worktree session switches, resets on worktree change, and keeps mode=turn session-bound", async () => {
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
      const strVal = String(value);
      this.attrs.set(name, strVal);
      if (name.startsWith("data-")) {
        const camel = name
          .slice(5)
          .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
        this.dataset[camel] = strVal;
      }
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
    scrollIntoView() {}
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

  const sharedCwd = "/home/dev/wt-shared-diff-preserve";
  const otherCwd = "/home/dev/wt-other-diff-reset";
  const calls: Array<Record<string, unknown>> = [];

  const detailHunk = (label: string) => [
    {
      header: "@@ -1,1 +1,2 @@",
      lines: [
        { type: "ctx" as const, oldLine: 1, newLine: 1, content: "const a = 1;" },
        { type: "add" as const, newLine: 2, content: `const b = "${label}";` },
      ],
    },
  ];

  const snapshot = buildInitialLiveSnapshot();
  snapshot.hosts = [
    {
      id: "local",
      name: "本机",
      isLocal: true,
      status: "online",
      endpoint: "http://127.0.0.1:0",
      projects: ["metis"],
      pendingCount: 0,
      runningCount: 0,
    },
  ];
  snapshot.sessions = [
    {
      id: "s-wt-1",
      title: "Session 1",
      hostId: "local",
      hostName: "本机",
      isRemote: false,
      project: "metis",
      cwd: sharedCwd,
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
    },
    {
      id: "s-wt-2",
      title: "Session 2",
      hostId: "local",
      hostName: "本机",
      isRemote: false,
      project: "metis",
      cwd: sharedCwd,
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
    },
  ];

  const bridge = {
    getWorkspaceDiff: async (
      _nodeId: string,
      _workspaceId?: string,
      opts?: Record<string, unknown>,
    ) => {
      calls.push({ ...(opts ?? {}) });
      if (opts?.mode === "turn") {
        const sid = String(opts.sessionId ?? "");
        const seq = Number(opts.seq ?? 0);
        const turnFile = `${sid}-turn-${seq}.ts`;
        return {
          scope: "turn" as const,
          turn: seq,
          turnSeq: seq,
          isGitRepo: true,
          files: [
            makeDiffFile({
              path: turnFile,
              hunksLoaded: true,
              hunks: detailHunk(turnFile),
            }),
          ],
        };
      }
      if (opts?.cwd === otherCwd) {
        return {
          scope: "working-tree" as const,
          isGitRepo: true,
          fingerprint: "fp-other",
          files: [
            makeDiffFile({
              path: "src/other.ts",
              hunksLoaded: true,
              hunks: detailHunk("other"),
            }),
          ],
        };
      }
      if (opts?.path) {
        return {
          scope: "working-tree" as const,
          isGitRepo: true,
          fingerprint: "fp-shared",
          files: [
            makeDiffFile({
              path: String(opts.path),
              hunksLoaded: true,
              hunks: detailHunk(String(opts.path)),
            }),
          ],
        };
      }
      return {
        scope: "working-tree" as const,
        isGitRepo: true,
        fingerprint: "fp-shared",
        files: [
          makeDiffFile({ path: "src/a.ts", hunksLoaded: false, hunks: [] }),
          makeDiffFile({ path: "src/b.ts", hunksLoaded: false, hunks: [] }),
        ],
      };
    },
  } as unknown as RendererBridge;

  const renderDiff = (props: {
    sessionId?: string;
    cwd: string;
    focusedTurnSeq?: number | null;
    focusedNonce?: number;
    availableTurns?: Array<{ seq: number; turn: number; files: [] }>;
  }) =>
    React.createElement(
      MetisBridgeContext.Provider,
      {
        value: {
          bridge,
          snapshot,
          theme: "dark",
          setTheme: () => {},
        },
      },
      React.createElement(DiffView, {
        nodeId: "local",
        workspaceId: "metis",
        sessionId: props.sessionId,
        cwd: props.cwd,
        active: true,
        focusedTurnSeq: props.focusedTurnSeq,
        focusedNonce: props.focusedNonce,
        availableTurns: props.availableTurns,
        comments: [],
        onAddComment: () => {},
        onRemoveComment: () => {},
        onSendComments: () => {},
      }),
    );

  try {
    // 1. Mount on session s-wt-1 and select src/b.ts
    await act(async () => {
      root.render(renderDiff({ sessionId: "s-wt-1", cwd: sharedCwd }));
    });
    const fileBBtn = container.querySelector('[data-diff-list-path="src/b.ts"]');
    assert.ok(fileBBtn, "expected src/b.ts in diff file list");
    await act(async () => {
      fileBBtn.click();
    });
    assert.ok(
      container.querySelector('[data-diff-file="src/b.ts"]'),
      "expected src/b.ts detail to be rendered",
    );
    const callCountBeforeSwitch = calls.length;

    // 2. Switch to s-wt-2 in the SAME worktree (with trailing slash variant):
    //    selection & detailState MUST survive with zero extra fetches
    await act(async () => {
      root.render(renderDiff({ sessionId: "s-wt-2", cwd: `${sharedCwd}/` }));
    });
    assert.ok(
      container.querySelector('[data-diff-file="src/b.ts"]'),
      "same-worktree session switch must preserve selectedPath and detailState",
    );
    assert.equal(
      calls.length,
      callCountBeforeSwitch,
      "same-worktree session switch must reuse working-tree summary & detail cache",
    );

    // 3. Switch to sessionless view in the SAME worktree: still preserves src/b.ts
    await act(async () => {
      root.render(renderDiff({ sessionId: undefined, cwd: sharedCwd }));
    });
    assert.ok(
      container.querySelector('[data-diff-file="src/b.ts"]'),
      "switching to sessionless in same worktree must preserve selectedPath",
    );

    // 4. Switch to a DIFFERENT worktree: resets selection and loads otherCwd
    await act(async () => {
      root.render(renderDiff({ sessionId: "s-wt-2", cwd: otherCwd }));
    });
    assert.equal(
      container.querySelector('[data-diff-file="src/b.ts"]'),
      null,
      "switching worktree must clear previous selectedPath and detailState",
    );
    const otherFileBtn = container.querySelector(
      '[data-diff-list-path="src/other.ts"]',
    );
    assert.ok(
      otherFileBtn,
      "switching worktree must load the new worktree diff file list",
    );
    await act(async () => {
      otherFileBtn.click();
    });
    assert.ok(
      container.querySelector('[data-diff-file="src/other.ts"]'),
      "selecting file in new worktree renders its detail",
    );

    // 5. Turn mode still honors sessionId and resets when switching sessions
    await act(async () => {
      root.render(
        renderDiff({
          sessionId: "s-wt-1",
          cwd: sharedCwd,
          focusedTurnSeq: 4,
          focusedNonce: 1,
          availableTurns: [{ seq: 4, turn: 1, files: [] }],
        }),
      );
    });
    const turnCall1 = calls.at(-1);
    assert.equal(turnCall1?.mode, "turn");
    assert.equal(turnCall1?.sessionId, "s-wt-1");
    assert.equal(turnCall1?.seq, 4);

    await act(async () => {
      root.render(
        renderDiff({
          sessionId: "s-wt-2",
          cwd: sharedCwd,
          focusedTurnSeq: 9,
          focusedNonce: 2,
          availableTurns: [{ seq: 9, turn: 2, files: [] }],
        }),
      );
    });
    const turnCall2 = calls.at(-1);
    assert.equal(turnCall2?.mode, "turn");
    assert.equal(turnCall2?.sessionId, "s-wt-2");
    assert.equal(turnCall2?.seq, 9);
    const turn9Btn = container.querySelector(
      '[data-diff-list-path="s-wt-2-turn-9.ts"]',
    );
    assert.ok(turn9Btn, "expected s-wt-2-turn-9.ts in turn-9 file list");
    await act(async () => {
      turn9Btn!.click();
    });
    assert.ok(
      container.querySelector('[data-diff-file="s-wt-2-turn-9.ts"]'),
      "expected s-wt-2-turn-9.ts file detail before leaving turn mode",
    );

    // 6. P1 #4 regression: switching from mode === "turn" to sessionless L2 in the SAME worktree
    //    must reset mode, selectedPath, and detailState instead of retaining stale turn-mode files.
    await act(async () => {
      root.render(
        renderDiff({
          sessionId: undefined,
          cwd: sharedCwd,
          focusedTurnSeq: null,
          focusedNonce: 2,
          availableTurns: [],
        }),
      );
    });
    assert.equal(
      container.querySelector('[data-diff-file="s-wt-2-turn-9.ts"]'),
      null,
      "leaving turn mode to sessionless same-worktree view must clear stale turn detail",
    );
    assert.ok(
      container.querySelector('[data-diff-list-path="src/a.ts"]'),
      "sessionless same-worktree view must render working-tree file list",
    );

    // 7. P1 #4 regression: switching from mode === "turn" to a 0-turn session in the SAME worktree
    //    must also reset turn-mode state (and not linger in mode === "turn" when later moving to another session).
    await act(async () => {
      root.render(
        renderDiff({
          sessionId: "s-wt-1",
          cwd: sharedCwd,
          focusedTurnSeq: 4,
          focusedNonce: 3,
          availableTurns: [{ seq: 4, turn: 1, files: [] }],
        }),
      );
    });
    const turn4Btn = container.querySelector(
      '[data-diff-list-path="s-wt-1-turn-4.ts"]',
    );
    assert.ok(turn4Btn, "expected s-wt-1-turn-4.ts in turn-4 file list");
    await act(async () => {
      turn4Btn!.click();
    });
    assert.ok(
      container.querySelector('[data-diff-file="s-wt-1-turn-4.ts"]'),
      "expected s-wt-1-turn-4.ts file detail on s-wt-1",
    );
    await act(async () => {
      root.render(
        renderDiff({
          sessionId: "s-zero-turns",
          cwd: sharedCwd,
          focusedTurnSeq: null,
          focusedNonce: 3,
          availableTurns: [],
        }),
      );
    });
    assert.equal(
      container.querySelector('[data-diff-file="s-wt-1-turn-4.ts"]'),
      null,
      "leaving turn mode to 0-turn session in same worktree must clear stale turn detail",
    );
    assert.ok(
      container.querySelector('[data-diff-list-path="src/a.ts"]'),
      "0-turn session in same worktree must show working-tree file list",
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
