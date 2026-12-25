import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import type {
  TurnChangeAnnouncement,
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
  areFileTreesEqual,
  buildFilesWorkspaceScopeKey,
  createFilesCacheStore,
  fetchTreeWithExpandedDirs,
  isFileNotFoundError,
  mergeExpandedDirectories,
  planFilesSilentRevalidation,
  reconcileSilentFileContent,
  recordFilesWorkspaceSignal,
  shouldRevalidateFilesAfterFingerprintProbe,
  shouldRevalidateFilesOnActivate,
} = await import("../renderer/components/FilesView.tsx");

const { computeTurnSignal } = await import(
  "../renderer/components/InspectorPane.tsx"
);

test("recordFilesWorkspaceSignal marks stale and purges scope cache when hidden, and schedules when active", () => {
  const store = createFilesCacheStore();
  const scopeA = "local::/repo-a::s-1";
  const scopeB = "local::/repo-b::s-2";

  store.fileContentCache.set(`${scopeA}::src/app.ts`, "v1");
  store.fileContentCache.set(`${scopeA}::README.md`, "readme-v1");
  store.fileContentCache.set(`${scopeB}::src/other.ts`, "other-v1");

  // First observation seeds baseline without triggering refetch or purging cache
  assert.deepEqual(
    recordFilesWorkspaceSignal(
      store,
      scopeA,
      {
        diffRevision: 1,
        gitStatusFingerprint: "sha1|main|0|0|0|0|100",
        turnSignal: "1:0",
      },
      false,
    ),
    { changed: false, shouldSchedule: false },
  );
  assert.equal(store.staleScopes.has(scopeA), false);
  assert.equal(store.fileContentCache.get(`${scopeA}::src/app.ts`), "v1");

  // Change while hidden: purges scopeA file content cache, marks stale, does NOT schedule
  assert.deepEqual(
    recordFilesWorkspaceSignal(
      store,
      scopeA,
      {
        diffRevision: 2,
        gitStatusFingerprint: "sha1|main|0|0|0|0|100",
        turnSignal: "1:0",
      },
      false,
    ),
    { changed: true, shouldSchedule: false },
  );
  assert.equal(store.staleScopes.has(scopeA), true);
  assert.equal(store.fileContentCache.has(`${scopeA}::src/app.ts`), false);
  assert.equal(store.fileContentCache.has(`${scopeA}::README.md`), false);
  // Other scopes' cache remains untouched
  assert.equal(
    store.fileContentCache.get(`${scopeB}::src/other.ts`),
    "other-v1",
  );

  // Duplicate signal while active is a no-op
  store.fileContentCache.set(`${scopeA}::src/app.ts`, "v2");
  assert.deepEqual(
    recordFilesWorkspaceSignal(
      store,
      scopeA,
      {
        diffRevision: 2,
        gitStatusFingerprint: "sha1|main|0|0|0|0|100",
        turnSignal: "1:0",
      },
      true,
    ),
    { changed: false, shouldSchedule: false },
  );
  assert.equal(store.fileContentCache.get(`${scopeA}::src/app.ts`), "v2");

  // Subagent turn revision bump while active schedules revalidation and purges scope cache
  assert.deepEqual(
    recordFilesWorkspaceSignal(
      store,
      scopeA,
      {
        diffRevision: 2,
        gitStatusFingerprint: "sha1|main|0|0|0|0|100",
        turnSignal: "1:1",
      },
      true,
    ),
    { changed: true, shouldSchedule: true },
  );
  assert.equal(store.staleScopes.has(scopeA), false);
  assert.equal(store.fileContentCache.has(`${scopeA}::src/app.ts`), false);

  // Git status fingerprint change while active schedules revalidation
  assert.deepEqual(
    recordFilesWorkspaceSignal(
      store,
      scopeA,
      {
        diffRevision: 2,
        gitStatusFingerprint: "sha1|main|1|0|1|0|200",
        turnSignal: "1:1",
      },
      true,
    ),
    { changed: true, shouldSchedule: true },
  );

  // Transient undefined signal values do not trigger spurious changes or reset baseline
  assert.deepEqual(
    recordFilesWorkspaceSignal(
      store,
      scopeA,
      {
        diffRevision: undefined,
        gitStatusFingerprint: undefined,
        turnSignal: undefined,
      },
      true,
    ),
    { changed: false, shouldSchedule: false },
  );
  assert.deepEqual(
    recordFilesWorkspaceSignal(
      store,
      scopeA,
      {
        diffRevision: 2,
        gitStatusFingerprint: "sha1|main|1|0|1|0|200",
        turnSignal: "1:1",
      },
      true,
    ),
    { changed: false, shouldSchedule: false },
  );
});

test("shouldRevalidateFilesOnActivate returns true when stale or cached", () => {
  const store = createFilesCacheStore();
  const scope = "local::/repo::s-1";

  assert.equal(shouldRevalidateFilesOnActivate(store, scope), false);

  store.staleScopes.add(scope);
  assert.equal(shouldRevalidateFilesOnActivate(store, scope), true);

  store.staleScopes.clear();
  assert.equal(shouldRevalidateFilesOnActivate(store, scope), false);

  store.treeCache.set(scope, [
    { name: "README.md", path: "README.md", kind: "file" },
  ]);
  assert.equal(shouldRevalidateFilesOnActivate(store, scope), true);
});

test("areFileTreesEqual compares nested file trees structurally", () => {
  const makeTree = (): WorkspaceFileNode[] => [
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
            { name: "fmt.ts", path: "src/utils/fmt.ts", kind: "file" },
          ],
        },
      ],
    },
    { name: "package.json", path: "package.json", kind: "file" },
  ];

  const base = makeTree();
  assert.equal(areFileTreesEqual(base, makeTree()), true);

  // Added entry
  const added = makeTree();
  added[0]!.children!.push({
    name: "new.ts",
    path: "src/new.ts",
    kind: "file",
  });
  assert.equal(areFileTreesEqual(base, added), false);

  // Removed entry
  const removed = makeTree();
  removed.pop();
  assert.equal(areFileTreesEqual(base, removed), false);

  // Renamed entry
  const renamed = makeTree();
  renamed[0]!.children![1]!.children![0] = {
    name: "format.ts",
    path: "src/utils/format.ts",
    kind: "file",
  };
  assert.equal(areFileTreesEqual(base, renamed), false);

  // Unloaded vs empty children distinction
  const unloadedDir: WorkspaceFileNode[] = [
    { name: "src", path: "src", kind: "dir" },
  ];
  const emptyLoadedDir: WorkspaceFileNode[] = [
    { name: "src", path: "src", kind: "dir", children: [] },
  ];
  assert.equal(areFileTreesEqual(unloadedDir, emptyLoadedDir), false);

  // Optional hasChildren metadata
  const withMetaA = [
    { name: "docs", path: "docs", kind: "dir", hasChildren: true },
  ] as WorkspaceFileNode[];
  const withMetaB = [
    { name: "docs", path: "docs", kind: "dir", hasChildren: false },
  ] as WorkspaceFileNode[];
  assert.equal(areFileTreesEqual(withMetaA, withMetaB), false);
});

test("mergeExpandedDirectories preserves surviving expanded dirs and prunes deleted ones", () => {
  const nextTree: WorkspaceFileNode[] = [
    {
      name: "src",
      path: "src",
      kind: "dir",
      children: [
        {
          name: "components",
          path: "src/components",
          kind: "dir",
          children: [
            {
              name: "FilesView.tsx",
              path: "src/components/FilesView.tsx",
              kind: "file",
            },
          ],
        },
        { name: "was-dir-now-file", path: "src/was-dir-now-file", kind: "file" },
      ],
    },
    { name: "docs", path: "docs", kind: "dir" },
  ];

  const merged = mergeExpandedDirectories(
    {
      src: true,
      "src/components": true,
      "src/deleted": true,
      "src/was-dir-now-file": true,
      docs: false,
      "ghost/nested": true,
    },
    nextTree,
  );

  assert.deepEqual(merged, {
    src: true,
    "src/components": true,
  });
});

test("reconcileSilentFileContent short-circuits exact matches and detects edits", () => {
  assert.deepEqual(reconcileSilentFileContent("line1\nline2", "line1\nline2"), {
    changed: false,
    content: "line1\nline2",
  });

  assert.deepEqual(reconcileSilentFileContent("line1\nline2", "line1\nline3"), {
    changed: true,
    content: "line1\nline3",
  });

  assert.deepEqual(reconcileSilentFileContent(null, "hello"), {
    changed: true,
    content: "hello",
  });
});

test("shouldRevalidateFilesAfterFingerprintProbe seeds baseline, skips unchanged/non-git, and triggers on change", () => {
  // First probe seeds baseline -> does not trigger extra revalidation
  assert.equal(
    shouldRevalidateFilesAfterFingerprintProbe(undefined, {
      isGitRepo: true,
      fingerprint: "fp-v1",
    }),
    false,
  );

  // Matching probe skips
  assert.equal(
    shouldRevalidateFilesAfterFingerprintProbe("fp-v1", {
      isGitRepo: true,
      fingerprint: "fp-v1",
    }),
    false,
  );

  // Changed probe triggers
  assert.equal(
    shouldRevalidateFilesAfterFingerprintProbe("fp-v1", {
      isGitRepo: true,
      fingerprint: "fp-v2",
    }),
    true,
  );

  // Non-git repo skips even if fingerprint differs or is absent
  assert.equal(
    shouldRevalidateFilesAfterFingerprintProbe("fp-v1", {
      isGitRepo: false,
      fingerprint: "fp-v2",
    }),
    false,
  );
  assert.equal(
    shouldRevalidateFilesAfterFingerprintProbe("fp-v1", {
      isGitRepo: false,
    }),
    false,
  );
  assert.equal(
    shouldRevalidateFilesAfterFingerprintProbe("fp-v1", {
      isGitRepo: true,
      fingerprint: "",
    }),
    false,
  );
  assert.equal(
    shouldRevalidateFilesAfterFingerprintProbe("fp-v1", null),
    false,
  );
});

test("fetchTreeWithExpandedDirs fetches shallow-to-deep with bounded concurrency, skips deleted dirs, and honors isStale", async () => {
  const dirFixtures: Record<string, WorkspaceFileNode[]> = {
    "": [
      { name: "a", path: "a", kind: "dir" },
      { name: "b", path: "b", kind: "dir" },
      { name: "c", path: "c", kind: "dir" },
      { name: "d", path: "d", kind: "dir" },
      { name: "e", path: "e", kind: "dir" },
      { name: "README.md", path: "README.md", kind: "file" },
    ],
    a: [{ name: "sub", path: "a/sub", kind: "dir" }],
    b: [{ name: "b.ts", path: "b/b.ts", kind: "file" }],
    c: [{ name: "c.ts", path: "c/c.ts", kind: "file" }],
    d: [{ name: "d.ts", path: "d/d.ts", kind: "file" }],
    e: [{ name: "e.ts", path: "e/e.ts", kind: "file" }],
    "a/sub": [{ name: "deep.ts", path: "a/sub/deep.ts", kind: "file" }],
  };

  const callOrder: string[] = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const bridge = {
    async getWorkspaceFiles(_nodeId: string, dir = ""): Promise<WorkspaceFileNode[]> {
      callOrder.push(dir);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      if (dir === "d") {
        throw new Error("transient error");
      }
      return (dirFixtures[dir] ?? []).map((n) => ({ ...n }));
    },
  };

  const result = await fetchTreeWithExpandedDirs({
    bridge,
    nodeId: "local",
    sessionId: "s-1",
    cwd: "/repo",
    expandedPaths: [
      "a/sub",
      "a",
      "b",
      "c",
      "d",
      "e",
      "deleted",
      "deleted/child",
    ],
    isStale: () => false,
    concurrency: 4,
  });

  assert.ok(result);
  assert.equal(callOrder[0], "");
  // Shallow depth-1 dirs fetched before depth-2 "a/sub"
  assert.equal(callOrder[callOrder.length - 1], "a/sub");
  // Deleted dirs never fetched
  assert.equal(callOrder.includes("deleted"), false);
  assert.equal(callOrder.includes("deleted/child"), false);
  // Bounded concurrency respected
  assert.ok(maxInFlight <= 4, `expected maxInFlight <= 4, got ${maxInFlight}`);
  // Nested child hydrated cleanly
  const aNode = result.find((n) => n.path === "a");
  assert.equal(aNode?.children?.[0]?.path, "a/sub");
  assert.equal(aNode?.children?.[0]?.children?.[0]?.path, "a/sub/deep.ts");

  // Stale check aborts and returns null
  let stale = false;
  const staleResult = await fetchTreeWithExpandedDirs({
    bridge: {
      async getWorkspaceFiles(_nodeId: string, dir = "") {
        if (dir === "") stale = true;
        return (dirFixtures[dir] ?? []).map((n) => ({ ...n }));
      },
    },
    nodeId: "local",
    sessionId: "s-1",
    cwd: "/repo",
    expandedPaths: ["a"],
    isStale: () => stale,
  });
  assert.equal(staleResult, null);
});

test("isFileNotFoundError distinguishes deleted file errors from transient/host errors", () => {
  assert.equal(isFileNotFoundError(new Error("ENOENT: no such file or directory")), true);
  assert.equal(isFileNotFoundError(new Error("HTTP 404 Not Found")), true);
  assert.equal(isFileNotFoundError(new Error("FILE_NOT_FOUND")), true);
  assert.equal(isFileNotFoundError(new Error("NOT_FOUND")), true);
  assert.equal(isFileNotFoundError(new Error("文件不存在")), true);
  assert.equal(isFileNotFoundError({ status: 404 }), true);
  assert.equal(isFileNotFoundError({ code: "ENOENT" }), true);

  // Non-file errors must stay silent during background revalidation
  assert.equal(isFileNotFoundError(new Error("NODE_NOT_FOUND")), false);
  assert.equal(isFileNotFoundError(new Error("SESSION_NOT_FOUND")), false);
  assert.equal(isFileNotFoundError(new Error("GIT_NOT_FOUND")), false);
  assert.equal(isFileNotFoundError(new Error("Request timed out")), false);
  assert.equal(isFileNotFoundError(null), false);
});

test("computeTurnSignal encodes latest turn seq and subagent revision", () => {
  assert.equal(computeTurnSignal(undefined), undefined);
  assert.equal(computeTurnSignal([]), undefined);

  const turns: TurnChangeAnnouncement[] = [
    { turn: 1, seq: 5, files: [], revision: 1 },
    { turn: 2, seq: 10, files: [], revision: 2 },
  ];
  assert.equal(computeTurnSignal(turns), "10:2");

  // Subagent update bumping revision changes signal
  const bumped: TurnChangeAnnouncement[] = [
    { turn: 1, seq: 5, files: [], revision: 1 },
    { turn: 2, seq: 10, files: [], revision: 3 },
  ];
  assert.equal(computeTurnSignal(bumped), "10:3");
});

test("planFilesSilentRevalidation coordinates focusedFileTarget jumps without races or wasted reads", () => {
  // 1. Normal revalidation (no jump target) keeps expanded dirs and re-reads open file
  assert.deepEqual(
    planFilesSilentRevalidation({
      expanded: { src: true, docs: false },
      selectedPath: "src/app.ts",
      focusedFileTarget: null,
      handledJumpNonce: null,
    }),
    {
      expandedPaths: ["src"],
      filePathToRead: "src/app.ts",
      waitForJumpNonce: null,
    },
  );

  // 2. Unhandled jump to a DIFFERENT (e.g. newly created) file:
  //    unions jump ancestors into expandedPaths and skips reading the stale previous file
  assert.deepEqual(
    planFilesSilentRevalidation({
      expanded: { src: true },
      selectedPath: "src/old.ts",
      focusedFileTarget: {
        path: "src/new-feature/widget.ts",
        startLine: 12,
        endLine: 15,
        nonce: 42,
      },
      handledJumpNonce: 41,
    }),
    {
      expandedPaths: ["src", "src/new-feature"],
      filePathToRead: null,
      waitForJumpNonce: null,
    },
  );

  // 3. Unhandled jump to the SAME already-selected file:
  //    reads the file and returns waitForJumpNonce so scroll/highlight waits for fresh lines
  assert.deepEqual(
    planFilesSilentRevalidation({
      expanded: { src: true },
      selectedPath: "src/app.ts",
      focusedFileTarget: {
        path: "src/app.ts",
        startLine: 50,
        endLine: 55,
        nonce: 43,
      },
      handledJumpNonce: 42,
    }),
    {
      expandedPaths: ["src"],
      filePathToRead: "src/app.ts",
      waitForJumpNonce: 43,
    },
  );

  // 4. Already-handled jump nonce behaves like normal revalidation
  assert.deepEqual(
    planFilesSilentRevalidation({
      expanded: { src: true },
      selectedPath: "src/app.ts",
      focusedFileTarget: {
        path: "src/other/ignored.ts",
        startLine: 5,
        nonce: 43,
      },
      handledJumpNonce: 43,
    }),
    {
      expandedPaths: ["src"],
      filePathToRead: "src/app.ts",
      waitForJumpNonce: null,
    },
  );
});

test("recordFilesWorkspaceSignal keeps signal and stale scope tracking bounded", () => {
  const store = createFilesCacheStore();
  for (let i = 0; i < 80; i += 1) {
    const scope = `local::/repo-${i}::s-${i}`;
    recordFilesWorkspaceSignal(
      store,
      scope,
      { diffRevision: 1, gitStatusFingerprint: "fp1", turnSignal: "1:0" },
      false,
    );
    recordFilesWorkspaceSignal(
      store,
      scope,
      { diffRevision: 2, gitStatusFingerprint: "fp1", turnSignal: "1:0" },
      false,
    );
  }
  assert.ok(store.lastSeenSignals.size <= 64);
  assert.ok(store.staleScopes.size <= 64);
  assert.equal(store.staleScopes.has("local::/repo-79::s-79"), true);
});

test("buildFilesWorkspaceScopeKey normalizes (hostId, cwd) so switching sessions in the same worktree reuses FilesCacheStore", () => {
  const scopeSessionA = buildFilesWorkspaceScopeKey({
    nodeId: "local",
    cwd: "/home/dev/metis/",
    sessionId: "s-1",
  });
  const scopeSessionB = buildFilesWorkspaceScopeKey({
    nodeId: "local",
    cwd: "/home/dev/metis",
    sessionId: "s-2",
  });
  const scopeSessionless = buildFilesWorkspaceScopeKey({
    nodeId: "local",
    cwd: "/home/dev/metis",
    sessionId: undefined,
  });
  const scopeOtherHost = buildFilesWorkspaceScopeKey({
    nodeId: "remote-1",
    cwd: "/home/dev/metis",
    sessionId: "s-3",
  });
  const scopeOtherWorktree = buildFilesWorkspaceScopeKey({
    nodeId: "local",
    cwd: "/home/dev/metis-wt2",
    sessionId: "s-1",
  });

  assert.equal(scopeSessionA, "local::cwd::/home/dev/metis");
  assert.equal(scopeSessionB, scopeSessionA);
  assert.equal(scopeSessionless, scopeSessionA);
  assert.notEqual(scopeOtherHost, scopeSessionA);
  assert.notEqual(scopeOtherWorktree, scopeSessionA);

  // Windows path variants normalize identically
  assert.equal(
    buildFilesWorkspaceScopeKey({
      nodeId: "win-1",
      cwd: "C:\\Users\\dev\\metis\\",
      sessionId: "s-1",
    }),
    buildFilesWorkspaceScopeKey({
      nodeId: "win-1",
      cwd: "c:/Users/dev/metis",
      sessionId: "s-2",
    }),
  );

  // Cache populated under session A is directly reused under session B & sessionless view
  const store = createFilesCacheStore();
  const cachedTree: WorkspaceFileNode[] = [
    {
      name: "src",
      path: "src",
      kind: "dir",
      children: [{ name: "app.ts", path: "src/app.ts", kind: "file" }],
    },
  ];
  store.treeCache.set(scopeSessionA, cachedTree);
  store.expandedCache.set(scopeSessionA, { src: true });
  store.fileContentCache.set(`${scopeSessionA}::src/app.ts`, "export const ok = 1;");

  assert.equal(store.treeCache.get(scopeSessionB), cachedTree);
  assert.deepEqual(store.expandedCache.get(scopeSessionless), { src: true });
  assert.equal(
    store.fileContentCache.get(`${scopeSessionB}::src/app.ts`),
    "export const ok = 1;",
  );
  assert.equal(store.treeCache.get(scopeOtherWorktree), undefined);
});
