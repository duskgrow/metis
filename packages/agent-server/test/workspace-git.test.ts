import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync as fsRealpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import test from "node:test";
import { resolveMetisWorktreesDir } from "@metis/dsh-adapter";
import {
  WORKSPACE_GIT_CHECKOUT_PATH,
  WORKSPACE_GIT_PATH,
  WORKSPACE_GIT_WORKTREE_PATH,
  WORKSPACE_GIT_WORKTREE_REMOVE_PATH,
  WORKSPACE_GIT_WORKTREES_PATH,
  WORKSPACE_PATHS_CHECK_PATH,
  WorkspaceGitService,
  createWorkspaceGitFetchHandler,
  deriveWorktreeDirSlug,
  isValidGitBranchName,
  isValidGitRef,
  probeWorkspaceGitHead,
  type ExecGitResult,
  type GitCommandRunner,
  type WorkspaceGitWireResponse,
  type WorkspaceGitWorktreeRemoveWireResponse,
  type WorkspaceGitWorktreeWireResponse,
  type WorkspaceGitWorktreesWireResponse,
  type WorkspacePathsCheckWireResponse,
} from "../src/workspace-git.ts";
import { apply } from "../dist/index.js";

// Native realpath expands Windows 8.3 temp names so fixture roots match Git.
const realpathSync = fsRealpathSync.native;

function git(cwd: string, args: readonly string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Metis Test",
      GIT_AUTHOR_EMAIL: "test@metis.local",
      GIT_COMMITTER_NAME: "Metis Test",
      GIT_COMMITTER_EMAIL: "test@metis.local",
    },
  }).trim();
}

function initTempRepo(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "core.autocrlf", "false"]);
  return dir;
}

function commitFile(
  dir: string,
  fileName: string,
  content: string,
  message: string,
): string {
  writeFileSync(join(dir, fileName), content, "utf8");
  git(dir, ["add", fileName]);
  git(dir, ["commit", "-m", message]);
  return git(dir, ["rev-parse", "HEAD"]);
}

function makeCountingGitRunner(): {
  readonly calls: Array<{
    readonly cwd: string;
    readonly args: readonly string[];
  }>;
  readonly runner: GitCommandRunner;
} {
  const calls: Array<{
    readonly cwd: string;
    readonly args: readonly string[];
  }> = [];
  const runner: GitCommandRunner = (
    cwd,
    args,
    timeoutMs,
  ): Promise<ExecGitResult> => {
    calls.push({ cwd, args: [...args] });
    return new Promise((resolvePromise) => {
      execFile(
        "git",
        args,
        {
          cwd,
          encoding: "utf8",
          maxBuffer: 8 * 1024 * 1024,
          timeout: timeoutMs,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          const out = typeof stdout === "string" ? stdout : "";
          const err = typeof stderr === "string" ? stderr : "";
          if (error) {
            resolvePromise({
              ok: false,
              stdout: out,
              stderr: err || error.message,
              code: (error as NodeJS.ErrnoException).code,
            });
            return;
          }
          resolvePromise({ ok: true, stdout: out, stderr: err });
        },
      );
    });
  };
  return { calls, runner };
}

test("resolveMetisWorktreesDir resolves METIS_HOME/worktrees", () => {
  const base = join(tmpdir(), "metis-home-sample");
  assert.equal(
    resolveMetisWorktreesDir(base),
    join(resolve(base), "worktrees"),
  );
});

test("L1 probe handles non-existent path and non-git directory without spawning git", async () => {
  const nonGitDir = realpathSync(mkdtempSync(join(tmpdir(), "metis-nongit-")));
  const missingDir = join(nonGitDir, "does-not-exist");
  try {
    const spy = makeCountingGitRunner();
    const service = new WorkspaceGitService({
      runGit: spy.runner,
      now: () => 1000,
    });

    const missing = await service.getWorkspaceGit(missingDir, { mode: "head" });
    assert.deepEqual(missing, {
      cwd: missingDir,
      pathExists: false,
      isGitRepo: false,
      isWorktree: false,
      branch: "",
      detached: false,
      refreshedAt: 1000,
    });

    const nonGit = await service.getWorkspaceGit(nonGitDir, { mode: "head" });
    assert.deepEqual(nonGit, {
      cwd: nonGitDir,
      pathExists: true,
      isGitRepo: false,
      isWorktree: false,
      branch: "",
      detached: false,
      refreshedAt: 1000,
    });

    const nonGitFull = await service.getWorkspaceGit(nonGitDir, {
      mode: "full",
      includeBranches: true,
    });
    assert.equal(nonGitFull.isGitRepo, false);
    assert.equal(
      spy.calls.length,
      0,
      "non-git and L1 queries must never spawn git",
    );
  } finally {
    rmSync(nonGitDir, { recursive: true, force: true });
  }
});

test("L1 pure-fs probe tracks main repo, subdirectory, branch switch, detached HEAD, and merge states with zero git spawns", async () => {
  const dir = initTempRepo("metis-l1-");
  try {
    const spy = makeCountingGitRunner();
    const service = new WorkspaceGitService({
      runGit: spy.runner,
      now: () => 2000,
    });

    // Unborn HEAD (before first commit)
    const unborn = await service.getWorkspaceGit(dir, { mode: "head" });
    assert.equal(unborn.pathExists, true);
    assert.equal(unborn.isGitRepo, true);
    assert.equal(unborn.repoRoot, dir);
    assert.equal(unborn.mainRepoRoot, dir);
    assert.equal(unborn.commonDir, join(dir, ".git"));
    assert.equal(unborn.isWorktree, false);
    assert.equal(unborn.branch, "main");
    assert.equal(unborn.detached, false);
    assert.equal(unborn.headSha, undefined);
    assert.equal(unborn.mergeState, null);

    const sha1 = commitFile(dir, "a.txt", "hello\n", "first commit");
    const subDir = join(dir, "nested", "dir");
    mkdirSync(subDir, { recursive: true });

    const fromSub = await service.getWorkspaceGit(subDir, { mode: "head" });
    assert.equal(fromSub.cwd, subDir);
    assert.equal(fromSub.repoRoot, dir);
    assert.equal(fromSub.mainRepoRoot, dir);
    assert.equal(fromSub.branch, "main");
    assert.equal(fromSub.detached, false);
    assert.equal(fromSub.headSha, sha1.slice(0, 7));
    assert.equal(fromSub.isWorktree, false);

    // Switch branch and re-probe via pure fs
    git(dir, ["checkout", "-b", "feat/fast-probe"]);
    const sha2 = commitFile(dir, "b.txt", "world\n", "second commit");
    const onFeature = await service.getWorkspaceGit(dir, { mode: "head" });
    assert.equal(onFeature.branch, "feat/fast-probe");
    assert.equal(onFeature.detached, false);
    assert.equal(onFeature.headSha, sha2.slice(0, 7));

    // Packed refs resolution via pure fs
    git(dir, ["pack-refs", "--all", "--prune"]);
    const packedProbe = await service.getWorkspaceGit(dir, { mode: "head" });
    assert.equal(packedProbe.branch, "feat/fast-probe");
    assert.equal(packedProbe.headSha, sha2.slice(0, 7));

    // Detached HEAD
    git(dir, ["checkout", "--detach", sha1]);
    const detached = await service.getWorkspaceGit(dir, { mode: "head" });
    assert.equal(detached.branch, "");
    assert.equal(detached.detached, true);
    assert.equal(detached.headSha, sha1.slice(0, 7));

    // Lightweight mergeState detection
    writeFileSync(join(dir, ".git", "MERGE_HEAD"), `${sha2}\n`, "utf8");
    const merging = await probeWorkspaceGitHead(dir);
    assert.equal(merging.mergeState, "merge");
    rmSync(join(dir, ".git", "MERGE_HEAD"));

    mkdirSync(join(dir, ".git", "rebase-merge"));
    const rebasing = await probeWorkspaceGitHead(dir);
    assert.equal(rebasing.mergeState, "rebase");
    rmSync(join(dir, ".git", "rebase-merge"), { recursive: true, force: true });

    assert.equal(
      spy.calls.length,
      0,
      "L1 mode=head must never invoke git subprocess",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L2 mode=full&includeBranches=1 computes dirty/untracked/branches, hits TTL cache, deduplicates in-flight calls, and invalidates on write or HEAD change", async () => {
  const dir = initTempRepo("metis-l2-");
  try {
    commitFile(dir, "tracked.txt", "v1\n", "init");
    git(dir, ["branch", "feature/beta"]);

    // Modify tracked file (unstaged), stage another file, add untracked file
    writeFileSync(join(dir, "tracked.txt"), "v2\n", "utf8");
    writeFileSync(join(dir, "staged.txt"), "staged\n", "utf8");
    git(dir, ["add", "staged.txt"]);
    writeFileSync(join(dir, "untracked.txt"), "new\n", "utf8");

    let currentTime = 10_000;
    const spy = makeCountingGitRunner();
    const service = new WorkspaceGitService({
      runGit: spy.runner,
      now: () => currentTime,
      ttlMs: 2_500,
    });

    // Concurrent calls should deduplicate in-flight status & branch subprocesses
    const [first, concurrent] = await Promise.all([
      service.getWorkspaceGit(dir, { mode: "full", includeBranches: true }),
      service.getWorkspaceGit(dir, { mode: "full", includeBranches: true }),
    ]);

    assert.equal(first.isGitRepo, true);
    assert.equal(first.branch, "main");
    assert.equal(first.dirtyCount, 3);
    assert.equal(first.stagedCount, 1);
    assert.equal(first.unstagedCount, 1);
    assert.equal(first.untrackedCount, 1);
    assert.equal(first.ahead, 0);
    assert.equal(first.behind, 0);
    assert.equal(first.upstream, null);
    assert.ok(first.branches && first.branches.length === 2);
    assert.equal(first.branches.find((b) => b.name === "main")?.current, true);
    assert.equal(
      first.branches.find((b) => b.name === "feature/beta")?.current,
      false,
    );
    assert.deepEqual(concurrent, first);
    assert.equal(
      spy.calls.length,
      2,
      "concurrent L2 calls should spawn only 1 status + 1 for-each-ref",
    );

    // Within TTL (t = 11_000): should hit cache with zero additional git spawns
    currentTime = 11_000;
    writeFileSync(join(dir, "extra-untracked.txt"), "cached-out\n", "utf8");
    const cached = await service.getWorkspaceGit(dir, {
      mode: "full",
      includeBranches: true,
    });
    assert.equal(
      cached.untrackedCount,
      1,
      "should return cached count within TTL",
    );
    assert.equal(spy.calls.length, 2, "cache hit must not spawn git");

    // After TTL expires (t = 13_000): refreshes and sees new untracked file
    currentTime = 13_000;
    const refreshed = await service.getWorkspaceGit(dir, {
      mode: "full",
      includeBranches: true,
    });
    assert.equal(refreshed.untrackedCount, 2);
    assert.equal(refreshed.dirtyCount, 4);
    assert.equal(spy.calls.length, 4);

    // External HEAD change within TTL immediately invalidates cache
    currentTime = 13_500;
    git(dir, ["checkout", "-b", "feature/gamma"]);
    const afterHeadChange = await service.getWorkspaceGit(dir, {
      mode: "full",
      includeBranches: true,
    });
    assert.equal(afterHeadChange.branch, "feature/gamma");
    assert.ok(
      afterHeadChange.branches?.some(
        (b) => b.name === "feature/gamma" && b.current,
      ),
    );
    assert.equal(
      spy.calls.length,
      6,
      "HEAD change must immediately invalidate L2 cache",
    );

    // Write operation (checkoutBranch) immediately invalidates cache within TTL
    currentTime = 13_800;
    const afterCheckout = await service.checkoutBranch({
      cwd: dir,
      branch: "main",
      create: false,
    });
    assert.equal(afterCheckout.branch, "main");
    assert.equal(
      afterCheckout.branches?.find((b) => b.name === "main")?.current,
      true,
    );
    assert.ok(
      spy.calls.length > 6,
      "checkoutBranch must invalidate cache and run fresh L2",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /api/metis/workspace-git/checkout switches, creates branches, validates names, and maps error codes", async () => {
  const dir = initTempRepo("metis-checkout-");
  try {
    commitFile(dir, "file.txt", "base\n", "init");
    git(dir, ["checkout", "-b", "develop"]);
    commitFile(dir, "file.txt", "develop-change\n", "develop commit");
    git(dir, ["checkout", "main"]);

    const handler = createWorkspaceGitFetchHandler();

    // Reject malicious/invalid branch names before invoking git
    assert.equal(isValidGitBranchName("-b"), false);
    assert.equal(isValidGitBranchName("--orphan"), false);
    assert.equal(isValidGitBranchName("a..b"), false);
    assert.equal(isValidGitBranchName("a~1"), false);
    assert.equal(isValidGitBranchName("a^2"), false);
    assert.equal(isValidGitBranchName("a:b"), false);
    assert.equal(isValidGitBranchName("has space"), false);
    assert.equal(isValidGitBranchName("back\\slash"), false);
    assert.equal(isValidGitRef("-flag"), false);
    assert.equal(isValidGitBranchName("feat/valid-1.0"), true);

    const badBranchRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_CHECKOUT_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd: dir, branch: "-malicious" }),
      }),
    );
    assert.equal(badBranchRes.status, 400);
    const badBranchBody = (await badBranchRes.json()) as { code: string };
    assert.equal(badBranchBody.code, "INVALID_BRANCH_NAME");

    // Switch to existing branch
    const switchRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_CHECKOUT_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd: dir, branch: "develop", create: false }),
      }),
    );
    assert.equal(switchRes.status, 200);
    const switchBody = (await switchRes.json()) as WorkspaceGitWireResponse;
    assert.equal(switchBody.branch, "develop");
    assert.ok(
      switchBody.branches?.some((b) => b.name === "develop" && b.current),
    );

    // Create new branch from baseRef 'main'
    const createRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_CHECKOUT_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cwd: dir,
          branch: "feat/from-main",
          create: true,
          baseRef: "main",
        }),
      }),
    );
    assert.equal(createRes.status, 200);
    const createBody = (await createRes.json()) as WorkspaceGitWireResponse;
    assert.equal(createBody.branch, "feat/from-main");
    assert.ok(
      createBody.branches?.some(
        (b) => b.name === "feat/from-main" && b.current,
      ),
    );

    // Duplicate branch creation returns 409 BRANCH_ALREADY_EXISTS
    const dupRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_CHECKOUT_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd: dir, branch: "develop", create: true }),
      }),
    );
    assert.equal(dupRes.status, 409);
    const dupBody = (await dupRes.json()) as { code: string };
    assert.equal(dupBody.code, "BRANCH_ALREADY_EXISTS");

    // Non-existent branch returns 400 BRANCH_NOT_FOUND
    const missingRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_CHECKOUT_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cwd: dir,
          branch: "does-not-exist",
          create: false,
        }),
      }),
    );
    assert.equal(missingRes.status, 400);
    const missingBody = (await missingRes.json()) as { code: string };
    assert.equal(missingBody.code, "BRANCH_NOT_FOUND");

    // Dirty working tree conflict on file.txt when switching to develop returns 409 DIRTY_WORKING_TREE
    writeFileSync(join(dir, "file.txt"), "uncommitted local edit\n", "utf8");
    const dirtyRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_CHECKOUT_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd: dir, branch: "develop", create: false }),
      }),
    );
    assert.equal(dirtyRes.status, 409);
    const dirtyBody = (await dirtyRes.json()) as { code: string };
    assert.equal(dirtyBody.code, "DIRTY_WORKING_TREE");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /api/metis/workspace-git/worktree creates isolated worktree under METIS_HOME/worktrees with independent HEAD", async () => {
  const mainRepo = initTempRepo("metis-wt-main-");
  const isolatedMetisHome = realpathSync(
    mkdtempSync(join(tmpdir(), "metis-wt-home-")),
  );
  try {
    const mainSha = commitFile(mainRepo, "README.md", "# main\n", "initial");
    git(mainRepo, ["branch", "other-main-branch"]);

    const handler = createWorkspaceGitFetchHandler({
      env: { ...process.env, METIS_HOME: isolatedMetisHome },
      now: () => Date.UTC(2026, 11, 14, 9, 0, 0),
    });

    // Create worktree with auto-generated branch name
    const createRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_WORKTREE_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd: mainRepo }),
      }),
    );
    assert.equal(createRes.status, 200);
    const created =
      (await createRes.json()) as WorkspaceGitWorktreeWireResponse;
    assert.equal(created.ok, true);
    assert.equal(created.baseRef, "HEAD");
    assert.equal(created.repoRoot, mainRepo);
    assert.match(created.branch, /^metis\/wt-20261214-[0-9a-f]{4}$/u);

    const expectedRoot = resolveMetisWorktreesDir(isolatedMetisHome);
    assert.ok(
      created.worktreePath.startsWith(expectedRoot),
      `expected worktree ${created.worktreePath} to live inside ${expectedRoot}`,
    );
    // Auto-generated branch metis/wt-YYYYMMDD-xxxx -> bare directory wt-YYYYMMDD-xxxx (no double suffix)
    assert.equal(
      basename(created.worktreePath),
      created.branch.slice("metis/".length),
    );
    assert.match(
      basename(created.worktreePath),
      /^wt-20261214-[0-9a-f]{4}$/u,
    );

    // L1 accurately detects worktree with independent HEAD and mainRepoRoot
    assert.equal(created.git.pathExists, true);
    assert.equal(created.git.isGitRepo, true);
    assert.equal(created.git.isWorktree, true);
    assert.equal(created.git.repoRoot, created.worktreePath);
    assert.equal(created.git.mainRepoRoot, mainRepo);
    assert.equal(created.git.commonDir, join(mainRepo, ".git"));
    assert.equal(created.git.branch, created.branch);
    assert.equal(created.git.headSha, mainSha.slice(0, 7));

    // Switching main repo branch MUST NOT affect worktree HEAD
    git(mainRepo, ["checkout", "other-main-branch"]);
    const mainHead = await probeWorkspaceGitHead(mainRepo);
    const wtHead = await probeWorkspaceGitHead(created.worktreePath);
    assert.equal(mainHead.branch, "other-main-branch");
    assert.equal(mainHead.isWorktree, false);
    assert.equal(mainHead.mainRepoRoot, mainRepo);
    assert.equal(wtHead.branch, created.branch);
    assert.equal(wtHead.isWorktree, true);
    assert.equal(wtHead.mainRepoRoot, mainRepo);

    // Attempting to checkout worktree's branch in main repo returns 409 BRANCH_USED_BY_WORKTREE
    const conflictRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_CHECKOUT_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cwd: mainRepo,
          branch: created.branch,
          create: false,
        }),
      }),
    );
    assert.equal(conflictRes.status, 409);
    const conflictBody = (await conflictRes.json()) as { code: string };
    assert.equal(conflictBody.code, "BRANCH_USED_BY_WORKTREE");

    // Invalid baseRef returns 400
    const badBaseRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_WORKTREE_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd: mainRepo, baseRef: "nonexistent-ref-xyz" }),
      }),
    );
    assert.equal(badBaseRes.status, 400);
    const badBaseBody = (await badBaseRes.json()) as { code: string };
    assert.equal(badBaseBody.code, "BASE_REF_NOT_FOUND");
  } finally {
    rmSync(isolatedMetisHome, { recursive: true, force: true });
    rmSync(mainRepo, { recursive: true, force: true });
  }
});

test("POST /api/metis/workspace-paths/check distinguishes existing, missing, file, git, worktree, and non-git paths", async () => {
  const mainRepo = initTempRepo("metis-check-main-");
  const nonGitDir = realpathSync(
    mkdtempSync(join(tmpdir(), "metis-check-nongit-")),
  );
  const isolatedMetisHome = realpathSync(
    mkdtempSync(join(tmpdir(), "metis-check-home-")),
  );
  try {
    commitFile(mainRepo, "a.txt", "ok\n", "init");
    const filePath = join(nonGitDir, "plain.txt");
    writeFileSync(filePath, "not a dir\n", "utf8");
    const missingPath = join(nonGitDir, "missing-dir");

    const service = new WorkspaceGitService({
      env: { ...process.env, METIS_HOME: isolatedMetisHome },
    });
    const wt = await service.createWorktree({
      cwd: mainRepo,
      branchName: "feat/check-wt",
    });
    const handler = createWorkspaceGitFetchHandler(service);

    const res = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_PATHS_CHECK_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          paths: [mainRepo, wt.worktreePath, nonGitDir, filePath, missingPath],
        }),
      }),
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as WorkspacePathsCheckWireResponse;
    assert.deepEqual(body.results[mainRepo], {
      exists: true,
      isDirectory: true,
      isGitRepo: true,
      isWorktree: false,
      branch: "main",
    });
    assert.deepEqual(body.results[wt.worktreePath], {
      exists: true,
      isDirectory: true,
      isGitRepo: true,
      isWorktree: true,
      branch: "feat/check-wt",
    });
    assert.deepEqual(body.results[nonGitDir], {
      exists: true,
      isDirectory: true,
      isGitRepo: false,
      isWorktree: false,
      branch: "",
    });
    assert.deepEqual(body.results[filePath], {
      exists: true,
      isDirectory: false,
      isGitRepo: false,
      isWorktree: false,
      branch: "",
    });
    assert.deepEqual(body.results[missingPath], {
      exists: false,
      isDirectory: false,
      isGitRepo: false,
      isWorktree: false,
      branch: "",
    });

    // Reject > 200 paths
    const tooManyRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_PATHS_CHECK_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          paths: Array.from({ length: 201 }, (_, i) =>
            join(nonGitDir, `p-${i}`),
          ),
        }),
      }),
    );
    assert.equal(tooManyRes.status, 400);
    assert.equal(
      ((await tooManyRes.json()) as { code: string }).code,
      "TOO_MANY_PATHS",
    );
  } finally {
    rmSync(isolatedMetisHome, { recursive: true, force: true });
    rmSync(nonGitDir, { recursive: true, force: true });
    rmSync(mainRepo, { recursive: true, force: true });
  }
});

test("GET /api/metis/workspace-git/worktrees lists main, managed, and external worktrees with scoped dirtyCount", async () => {
  const mainRepo = initTempRepo("metis-wt-list-main-");
  const isolatedMetisHome = realpathSync(
    mkdtempSync(join(tmpdir(), "metis-wt-list-home-")),
  );
  const externalBase = realpathSync(
    mkdtempSync(join(tmpdir(), "metis-wt-list-ext-")),
  );
  try {
    const mainSha = commitFile(mainRepo, "README.md", "# main\n", "initial");
    const spy = makeCountingGitRunner();
    const service = new WorkspaceGitService({
      env: { ...process.env, METIS_HOME: isolatedMetisHome },
      runGit: spy.runner,
      now: () => 1_760_000_000_123,
    });
    const handler = createWorkspaceGitFetchHandler(service);

    // Create two Metis-managed worktrees and one external unmanaged worktree
    const cleanWt = await service.createWorktree({
      cwd: mainRepo,
      branchName: "feat/managed-clean",
    });
    const dirtyWt = await service.createWorktree({
      cwd: mainRepo,
      branchName: "feat/managed-dirty",
    });
    writeFileSync(
      join(dirtyWt.worktreePath, "README.md"),
      "# changed\n",
      "utf8",
    );
    writeFileSync(join(dirtyWt.worktreePath, "untracked.txt"), "hi\n", "utf8");

    const externalWt = join(externalBase, "manual-wt");
    git(mainRepo, [
      "worktree",
      "add",
      "-b",
      "feat/external",
      "--",
      externalWt,
      "HEAD",
    ]);
    writeFileSync(join(externalWt, "ext-dirty.txt"), "dirty\n", "utf8");
    // Also dirty main repo to verify we don't spend git status on main repo
    writeFileSync(join(mainRepo, "main-dirty.txt"), "dirty\n", "utf8");

    spy.calls.length = 0;
    const res = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_GIT_WORKTREES_PATH}?cwd=${encodeURIComponent(mainRepo)}`,
      ),
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as WorkspaceGitWorktreesWireResponse;

    assert.equal(body.repoRoot, mainRepo);
    assert.equal(
      body.managedRoot,
      resolve(resolveMetisWorktreesDir(isolatedMetisHome)),
    );
    assert.equal(body.refreshedAt, 1_760_000_000_123);
    assert.equal(body.worktrees.length, 4);

    const mainEntry = body.worktrees.find((w) => w.path === mainRepo);
    assert.ok(mainEntry);
    assert.equal(mainEntry.isMain, true);
    assert.equal(mainEntry.isManaged, false);
    assert.equal(mainEntry.pathExists, true);
    assert.equal(mainEntry.branch, "main");
    assert.equal(mainEntry.headSha, mainSha.slice(0, 7));
    assert.equal(mainEntry.detached, false);
    assert.equal(mainEntry.dirtyCount, undefined);

    const cleanEntry = body.worktrees.find(
      (w) => w.path === cleanWt.worktreePath,
    );
    assert.ok(cleanEntry);
    assert.equal(cleanEntry.isMain, false);
    assert.equal(cleanEntry.isManaged, true);
    assert.equal(cleanEntry.pathExists, true);
    assert.equal(cleanEntry.branch, "feat/managed-clean");
    assert.equal(cleanEntry.dirtyCount, 0);

    const dirtyEntry = body.worktrees.find(
      (w) => w.path === dirtyWt.worktreePath,
    );
    assert.ok(dirtyEntry);
    assert.equal(dirtyEntry.isMain, false);
    assert.equal(dirtyEntry.isManaged, true);
    assert.equal(dirtyEntry.pathExists, true);
    assert.equal(dirtyEntry.branch, "feat/managed-dirty");
    assert.equal(dirtyEntry.dirtyCount, 2);

    const extEntry = body.worktrees.find((w) => w.path === externalWt);
    assert.ok(extEntry);
    assert.equal(extEntry.isMain, false);
    assert.equal(extEntry.isManaged, false);
    assert.equal(extEntry.pathExists, true);
    assert.equal(extEntry.branch, "feat/external");
    assert.equal(extEntry.dirtyCount, 1);

    // Verify git status was invoked for ALL linked worktrees (managed + external), but NOT main repo
    const statusCalls = spy.calls.filter((c) => c.args[0] === "status");
    assert.equal(statusCalls.length, 3);
    assert.deepEqual(
      statusCalls.map((c) => c.cwd).sort(),
      [cleanWt.worktreePath, dirtyWt.worktreePath, externalWt].sort(),
    );
  } finally {
    rmSync(isolatedMetisHome, { recursive: true, force: true });
    rmSync(externalBase, { recursive: true, force: true });
    rmSync(mainRepo, { recursive: true, force: true });
  }
});

test("POST /api/metis/workspace-git/worktree/remove rejects main repo, external worktree, and traversal paths with 403 UNMANAGED_WORKTREE", async () => {
  const mainRepo = initTempRepo("metis-wt-guard-main-");
  const isolatedMetisHome = realpathSync(
    mkdtempSync(join(tmpdir(), "metis-wt-guard-home-")),
  );
  const externalBase = realpathSync(
    mkdtempSync(join(tmpdir(), "metis-wt-guard-ext-")),
  );
  try {
    commitFile(mainRepo, "README.md", "# main\n", "initial");
    const externalWt = join(externalBase, "external-wt");
    git(mainRepo, [
      "worktree",
      "add",
      "-b",
      "feat/ext-guard",
      "--",
      externalWt,
      "HEAD",
    ]);

    const handler = createWorkspaceGitFetchHandler({
      env: { ...process.env, METIS_HOME: isolatedMetisHome },
    });
    const managedRoot = resolveMetisWorktreesDir(isolatedMetisHome);

    const forbiddenTargets = [
      mainRepo,
      externalWt,
      managedRoot,
      join(managedRoot, "..", "escaped-dir"),
      `${managedRoot}-sibling/wt`,
    ];

    for (const target of forbiddenTargets) {
      const res = await handler(
        new Request(`http://127.0.0.1${WORKSPACE_GIT_WORKTREE_REMOVE_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            cwd: mainRepo,
            worktreePath: target,
            force: true,
          }),
        }),
      );
      assert.equal(res.status, 403, `expected 403 for target ${target}`);
      const body = (await res.json()) as { ok: boolean; code: string };
      assert.equal(body.ok, false);
      assert.equal(body.code, "UNMANAGED_WORKTREE");
    }

    // Main repo and external worktree remain completely intact
    assert.equal(existsSync(mainRepo), true);
    assert.equal(existsSync(externalWt), true);
  } finally {
    rmSync(isolatedMetisHome, { recursive: true, force: true });
    rmSync(externalBase, { recursive: true, force: true });
    rmSync(mainRepo, { recursive: true, force: true });
  }
});

test("POST /api/metis/workspace-git/worktree/remove refuses dirty worktree (409 DIRTY_WORKTREE) until force=true", async () => {
  const mainRepo = initTempRepo("metis-wt-dirty-main-");
  const isolatedMetisHome = realpathSync(
    mkdtempSync(join(tmpdir(), "metis-wt-dirty-home-")),
  );
  try {
    commitFile(mainRepo, "README.md", "# main\n", "initial");
    const service = new WorkspaceGitService({
      env: { ...process.env, METIS_HOME: isolatedMetisHome },
    });
    const handler = createWorkspaceGitFetchHandler(service);

    const wt = await service.createWorktree({
      cwd: mainRepo,
      branchName: "feat/dirty-remove",
    });
    writeFileSync(join(wt.worktreePath, "README.md"), "# dirty edit\n", "utf8");
    writeFileSync(join(wt.worktreePath, "extra.txt"), "untracked\n", "utf8");

    // Default (force=false) must refuse and report dirtyCount
    const refusedRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_WORKTREE_REMOVE_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cwd: mainRepo,
          worktreePath: wt.worktreePath,
        }),
      }),
    );
    assert.equal(refusedRes.status, 409);
    const refusedRaw = await refusedRes.text();
    const refusedBody = JSON.parse(refusedRaw) as {
      ok: boolean;
      code: string;
      dirtyCount: number;
      error: string;
    };
    assert.equal(refusedBody.ok, false);
    assert.equal(refusedBody.code, "DIRTY_WORKTREE");
    assert.equal(refusedBody.dirtyCount, 2);
    assert.ok(
      refusedRaw.indexOf('"code"') < refusedRaw.indexOf('"error"'),
      `expected "code" to appear before "error" in error JSON: ${refusedRaw}`,
    );
    assert.ok(
      refusedRaw.indexOf('"dirtyCount"') < refusedRaw.indexOf('"error"'),
      `expected "dirtyCount" to appear before "error" in error JSON: ${refusedRaw}`,
    );
    assert.equal(existsSync(wt.worktreePath), true);

    // Passing force=true removes the dirty worktree
    const forcedRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_WORKTREE_REMOVE_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cwd: mainRepo,
          worktreePath: wt.worktreePath,
          force: true,
        }),
      }),
    );
    assert.equal(forcedRes.status, 200);
    const forcedBody =
      (await forcedRes.json()) as WorkspaceGitWorktreeRemoveWireResponse;
    assert.equal(forcedBody.ok, true);
    assert.equal(forcedBody.removedPath, wt.worktreePath);
    assert.equal(forcedBody.repoRoot, mainRepo);
    assert.equal(forcedBody.branch, "feat/dirty-remove");
    assert.equal(forcedBody.branchDeleted, false);
    assert.equal(existsSync(wt.worktreePath), false);
    // Empty repo parent dir under managedRoot was also cleaned up
    assert.equal(existsSync(dirname(wt.worktreePath)), false);
  } finally {
    rmSync(isolatedMetisHome, { recursive: true, force: true });
    rmSync(mainRepo, { recursive: true, force: true });
  }
});

test("POST /api/metis/workspace-git/worktree/remove removes clean worktree with deleteBranch (merged & unmerged) and supports commondir-only removal without cwd", async () => {
  const mainRepo = initTempRepo("metis-wt-clean-main-");
  const isolatedMetisHome = realpathSync(
    mkdtempSync(join(tmpdir(), "metis-wt-clean-home-")),
  );
  try {
    commitFile(mainRepo, "README.md", "# main\n", "initial");
    const service = new WorkspaceGitService({
      env: { ...process.env, METIS_HOME: isolatedMetisHome },
    });
    const handler = createWorkspaceGitFetchHandler(service);

    // 1) Clean worktree at HEAD (fully merged) + deleteBranch: true -> deletes branch
    const mergedWt = await service.createWorktree({
      cwd: mainRepo,
      branchName: "feat/clean-merged",
    });
    const mergedRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_WORKTREE_REMOVE_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cwd: mainRepo,
          worktreePath: mergedWt.worktreePath,
          deleteBranch: true,
        }),
      }),
    );
    assert.equal(mergedRes.status, 200);
    const mergedBody =
      (await mergedRes.json()) as WorkspaceGitWorktreeRemoveWireResponse;
    assert.equal(mergedBody.ok, true);
    assert.equal(mergedBody.removedPath, mergedWt.worktreePath);
    assert.equal(mergedBody.repoRoot, mainRepo);
    assert.equal(mergedBody.branch, "feat/clean-merged");
    assert.equal(mergedBody.branchDeleted, true);
    assert.equal(mergedBody.branchDeleteError, undefined);
    assert.equal(existsSync(mergedWt.worktreePath), false);
    assert.equal(git(mainRepo, ["branch", "--list", "feat/clean-merged"]), "");

    // 2) Clean worktree with unmerged commit + deleteBranch: true (without force)
    //    succeeds removing worktree and honestly reports branchDeleted: false + error
    const unmergedWt = await service.createWorktree({
      cwd: mainRepo,
      branchName: "feat/unmerged-branch",
    });
    commitFile(
      unmergedWt.worktreePath,
      "feature.txt",
      "work\n",
      "unmerged commit",
    );

    const unmergedRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_WORKTREE_REMOVE_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cwd: mainRepo,
          worktreePath: unmergedWt.worktreePath,
          deleteBranch: true,
        }),
      }),
    );
    assert.equal(unmergedRes.status, 200);
    const unmergedBody =
      (await unmergedRes.json()) as WorkspaceGitWorktreeRemoveWireResponse;
    assert.equal(unmergedBody.ok, true);
    assert.equal(unmergedBody.branch, "feat/unmerged-branch");
    assert.equal(unmergedBody.branchDeleted, false);
    assert.ok(
      typeof unmergedBody.branchDeleteError === "string" &&
        unmergedBody.branchDeleteError.length > 0,
    );
    assert.equal(existsSync(unmergedWt.worktreePath), false);
    assert.equal(
      git(mainRepo, ["branch", "--list", "feat/unmerged-branch"]),
      "feat/unmerged-branch",
    );

    // 3) Remove passing ONLY worktreePath (no cwd) — derives mainRepo via commondir
    const noCwdWt = await service.createWorktree({
      cwd: mainRepo,
      branchName: "feat/commondir-only",
    });
    const noCwdRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_WORKTREE_REMOVE_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          worktreePath: noCwdWt.worktreePath,
          deleteBranch: true,
        }),
      }),
    );
    assert.equal(noCwdRes.status, 200);
    const noCwdBody =
      (await noCwdRes.json()) as WorkspaceGitWorktreeRemoveWireResponse;
    assert.equal(noCwdBody.ok, true);
    assert.equal(noCwdBody.removedPath, noCwdWt.worktreePath);
    assert.equal(noCwdBody.repoRoot, mainRepo);
    assert.equal(noCwdBody.branch, "feat/commondir-only");
    assert.equal(noCwdBody.branchDeleted, true);
    assert.equal(existsSync(noCwdWt.worktreePath), false);
    assert.equal(
      git(mainRepo, ["branch", "--list", "feat/commondir-only"]),
      "",
    );
  } finally {
    rmSync(isolatedMetisHome, { recursive: true, force: true });
    rmSync(mainRepo, { recursive: true, force: true });
  }
});

test("agent-server apply mounts all 6 workspace git/paths routes on connection.fetch.register", async () => {
  const dir = initTempRepo("metis-apply-git-");
  const metisHomeDir = mkdtempSync(join(tmpdir(), "metis-apply-git-home-"));
  const previousHome = process.env.METIS_HOME;
  process.env.METIS_HOME = metisHomeDir;
  const disposers: Array<() => void> = [];
  try {
    commitFile(dir, "index.txt", "hello\n", "init");

    const registeredFetchRoutes: Array<{
      path: string;
      methods: readonly string[];
      requestBody: string;
      fetch: (req: Request) => Promise<Response>;
    }> = [];

    const ctx = {
      webServer: {
        register: () => () => {},
        getOrigin: () => "http://127.0.0.1:4790",
      },
      connection: {
        authenticatedUrl: (base: string) => `${base}?token=secret`,
        authorizeIndex: () => true,
        authorizeConnect: () => {},
        fetch: {
          register: (route: {
            path: string;
            methods: readonly string[];
            requestBody: string;
            fetch: (req: Request) => Promise<Response>;
          }) => {
            registeredFetchRoutes.push(route);
            return () => {};
          },
        },
      },
      effect: (fn: () => (() => void) | void) => {
        const dispose = fn();
        if (typeof dispose === "function") disposers.push(dispose);
      },
    };

    apply(ctx, { authorizedDevicesFile: join(dir, "devices.json") });

    const gitRoute = registeredFetchRoutes.find(
      (r) => r.path === WORKSPACE_GIT_PATH,
    );
    const checkoutRoute = registeredFetchRoutes.find(
      (r) => r.path === WORKSPACE_GIT_CHECKOUT_PATH,
    );
    const worktreeRoute = registeredFetchRoutes.find(
      (r) => r.path === WORKSPACE_GIT_WORKTREE_PATH,
    );
    const worktreesRoute = registeredFetchRoutes.find(
      (r) => r.path === WORKSPACE_GIT_WORKTREES_PATH,
    );
    const worktreeRemoveRoute = registeredFetchRoutes.find(
      (r) => r.path === WORKSPACE_GIT_WORKTREE_REMOVE_PATH,
    );
    const pathsRoute = registeredFetchRoutes.find(
      (r) => r.path === WORKSPACE_PATHS_CHECK_PATH,
    );

    assert.ok(gitRoute, "expected /api/metis/workspace-git route");
    assert.deepEqual(gitRoute.methods, ["GET"]);
    assert.ok(
      checkoutRoute,
      "expected /api/metis/workspace-git/checkout route",
    );
    assert.deepEqual(checkoutRoute.methods, ["POST"]);
    assert.ok(
      worktreeRoute,
      "expected /api/metis/workspace-git/worktree route",
    );
    assert.deepEqual(worktreeRoute.methods, ["POST"]);
    assert.ok(
      worktreesRoute,
      "expected /api/metis/workspace-git/worktrees route",
    );
    assert.deepEqual(worktreesRoute.methods, ["GET"]);
    assert.ok(
      worktreeRemoveRoute,
      "expected /api/metis/workspace-git/worktree/remove route",
    );
    assert.deepEqual(worktreeRemoveRoute.methods, ["POST"]);
    assert.ok(pathsRoute, "expected /api/metis/workspace-paths/check route");
    assert.deepEqual(pathsRoute.methods, ["POST"]);

    const res = await gitRoute.fetch(
      new Request(
        `http://127.0.0.1${WORKSPACE_GIT_PATH}?cwd=${encodeURIComponent(dir)}&mode=head`,
      ),
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as WorkspaceGitWireResponse;
    assert.equal(json.isGitRepo, true);
    assert.equal(json.branch, "main");
  } finally {
    for (const dispose of disposers) dispose();
    if (previousHome === undefined) delete process.env.METIS_HOME;
    else process.env.METIS_HOME = previousHome;
    rmSync(dir, { recursive: true, force: true });
    rmSync(metisHomeDir, { recursive: true, force: true });
  }
});

test("deriveWorktreeDirSlug flattens branches, strips metis/ prefix, guards Windows reserved names, and caps length", () => {
  assert.equal(deriveWorktreeDirSlug("fix-sidebar"), "fix-sidebar");
  assert.equal(deriveWorktreeDirSlug("feat/login"), "feat-login");
  assert.equal(deriveWorktreeDirSlug("release/v1.2"), "release-v1.2");
  assert.equal(
    deriveWorktreeDirSlug("metis/wt-20261214-a1b2"),
    "wt-20261214-a1b2",
  );
  assert.equal(deriveWorktreeDirSlug("metis/feat/nested"), "feat-nested");

  // Windows reserved device names (case-insensitive, bare or with extension)
  assert.equal(deriveWorktreeDirSlug("con"), "wt-con");
  assert.equal(deriveWorktreeDirSlug("CON"), "wt-con");
  assert.equal(deriveWorktreeDirSlug("NUL"), "wt-nul");
  assert.equal(deriveWorktreeDirSlug("prn"), "wt-prn");
  assert.equal(deriveWorktreeDirSlug("aux"), "wt-aux");
  assert.equal(deriveWorktreeDirSlug("COM1"), "wt-com1");
  assert.equal(deriveWorktreeDirSlug("lpt9"), "wt-lpt9");
  assert.equal(deriveWorktreeDirSlug("con.txt"), "wt-con.txt");
  assert.equal(deriveWorktreeDirSlug("NUL.log"), "wt-nul.log");
  // Non-reserved names starting with similar prefixes remain untouched
  assert.equal(deriveWorktreeDirSlug("console"), "console");
  assert.equal(deriveWorktreeDirSlug("com10"), "com10");
  assert.equal(deriveWorktreeDirSlug("nul-fix"), "nul-fix");

  // Non-ASCII-only falls back to "wt"
  assert.equal(deriveWorktreeDirSlug("中文分支"), "wt");
  assert.equal(deriveWorktreeDirSlug("metis/中文"), "wt");

  // Max length 48 without trailing dots or dashes
  const longBranch =
    "feat/this-is-a-very-long-branch-name-that-exceeds-forty-eight-chars";
  const longSlug = deriveWorktreeDirSlug(longBranch);
  assert.ok(longSlug.length <= 48, `expected <= 48 chars, got ${longSlug.length}`);
  assert.ok(!longSlug.endsWith("-") && !longSlug.endsWith("."));
});

test("createWorktree uses clean deterministic directory names, handles collisions (-2, -3, hex fallback), and protects Windows reserved names", async () => {
  const mainRepo = initTempRepo("metis-wt-naming-");
  const isolatedMetisHome = realpathSync(
    mkdtempSync(join(tmpdir(), "metis-wt-naming-home-")),
  );
  try {
    commitFile(mainRepo, "README.md", "# naming\\n", "initial");

    let randCounter = 0;
    const service = new WorkspaceGitService({
      env: { ...process.env, METIS_HOME: isolatedMetisHome },
      now: () => Date.UTC(2026, 11, 14, 9, 0, 0),
      randomBytes: (size: number) => {
        randCounter += 1;
        return Buffer.alloc(size, 0xa0 + randCounter);
      },
    });

    const repoWorktreesDir = join(
      resolveMetisWorktreesDir(isolatedMetisHome),
      basename(mainRepo),
    );

    // 1) Clean bare names without any random suffix
    const sidebarWt = await service.createWorktree({
      cwd: mainRepo,
      branchName: "fix-sidebar",
    });
    assert.equal(sidebarWt.worktreePath, join(repoWorktreesDir, "fix-sidebar"));
    assert.equal(sidebarWt.repoRoot, mainRepo);
    assert.equal(sidebarWt.git.mainRepoRoot, mainRepo);

    const loginWt = await service.createWorktree({
      cwd: mainRepo,
      branchName: "feat/login",
    });
    assert.equal(loginWt.worktreePath, join(repoWorktreesDir, "feat-login"));

    const releaseWt = await service.createWorktree({
      cwd: mainRepo,
      branchName: "release/v1.2",
    });
    assert.equal(
      releaseWt.worktreePath,
      join(repoWorktreesDir, "release-v1.2"),
    );

    // 2) Sequential numeric collision handling (-2, -3)
    const loginCollision2 = await service.createWorktree({
      cwd: mainRepo,
      branchName: "feat-login",
    });
    assert.equal(
      loginCollision2.worktreePath,
      join(repoWorktreesDir, "feat-login-2"),
    );

    const loginCollision3 = await service.createWorktree({
      cwd: mainRepo,
      branchName: "feat+login",
    });
    assert.equal(
      loginCollision3.worktreePath,
      join(repoWorktreesDir, "feat-login-3"),
    );

    // 3) Auto-generated branch produces wt-YYYYMMDD-xxxx without double suffix
    const autoWt = await service.createWorktree({ cwd: mainRepo });
    assert.equal(autoWt.branch, "metis/wt-20261214-a1a1");
    assert.equal(
      autoWt.worktreePath,
      join(repoWorktreesDir, "wt-20261214-a1a1"),
    );

    // 4) Non-ASCII-only branches fall back to wt, wt-2
    const cjkWt1 = await service.createWorktree({
      cwd: mainRepo,
      branchName: "中文分支",
    });
    assert.equal(cjkWt1.worktreePath, join(repoWorktreesDir, "wt"));

    const cjkWt2 = await service.createWorktree({
      cwd: mainRepo,
      branchName: "另一个分支",
    });
    assert.equal(cjkWt2.worktreePath, join(repoWorktreesDir, "wt-2"));

    // 5) Windows reserved device names (POSIX git allows creating refs named con/NUL)
    if (process.platform !== "win32") {
      const conWt = await service.createWorktree({
        cwd: mainRepo,
        branchName: "con",
      });
      assert.equal(conWt.worktreePath, join(repoWorktreesDir, "wt-con"));

      const nulWt = await service.createWorktree({
        cwd: mainRepo,
        branchName: "NUL",
      });
      assert.equal(nulWt.worktreePath, join(repoWorktreesDir, "wt-nul"));
    }

    // 6) Extreme collision fallback (>20 collisions) appends short random hex
    mkdirSync(join(repoWorktreesDir, "busy"), { recursive: true });
    for (let i = 2; i <= 20; i += 1) {
      mkdirSync(join(repoWorktreesDir, `busy-${i}`), { recursive: true });
    }
    const extremeWt = await service.createWorktree({
      cwd: mainRepo,
      branchName: "busy",
    });
    assert.match(basename(extremeWt.worktreePath), /^busy-[0-9a-f]{6}$/u);
    assert.equal(dirname(extremeWt.worktreePath), repoWorktreesDir);
  } finally {
    rmSync(isolatedMetisHome, { recursive: true, force: true });
    rmSync(mainRepo, { recursive: true, force: true });
  }
});

test("L1 head and L2 full probes accurately report mainRepoRoot for linked worktrees and nested subdirectories", async () => {
  const mainRepo = initTempRepo("metis-wt-probe-");
  const isolatedMetisHome = realpathSync(
    mkdtempSync(join(tmpdir(), "metis-wt-probe-home-")),
  );
  try {
    commitFile(mainRepo, "README.md", "# root\\n", "initial");

    const createService = new WorkspaceGitService({
      env: { ...process.env, METIS_HOME: isolatedMetisHome },
    });
    const wt = await createService.createWorktree({
      cwd: mainRepo,
      branchName: "feat/probe-main-root",
    });
    const wtSubDir = join(wt.worktreePath, "packages", "nested");
    mkdirSync(wtSubDir, { recursive: true });
    writeFileSync(join(wt.worktreePath, "untracked.txt"), "dirty\\n", "utf8");

    const spy = makeCountingGitRunner();
    const probeService = new WorkspaceGitService({
      runGit: spy.runner,
      now: () => 5_000,
    });

    // L1 head on linked worktree root (zero git spawns)
    const l1Wt = await probeService.getWorkspaceGit(wt.worktreePath, {
      mode: "head",
    });
    assert.equal(l1Wt.isGitRepo, true);
    assert.equal(l1Wt.isWorktree, true);
    assert.equal(l1Wt.repoRoot, wt.worktreePath);
    assert.equal(l1Wt.mainRepoRoot, mainRepo);
    assert.equal(l1Wt.commonDir, join(mainRepo, ".git"));
    assert.equal(l1Wt.branch, "feat/probe-main-root");

    // L1 head on subdirectory inside linked worktree (zero git spawns)
    const l1WtSub = await probeWorkspaceGitHead(wtSubDir);
    assert.equal(l1WtSub.isGitRepo, true);
    assert.equal(l1WtSub.isWorktree, true);
    assert.equal(l1WtSub.repoRoot, wt.worktreePath);
    assert.equal(l1WtSub.mainRepoRoot, mainRepo);
    assert.equal(
      spy.calls.length,
      0,
      "L1 probe on linked worktree must not spawn git",
    );

    // L2 full on linked worktree preserves mainRepoRoot with no extra git calls
    const l2Wt = await probeService.getWorkspaceGit(wt.worktreePath, {
      mode: "full",
      includeBranches: true,
    });
    assert.equal(l2Wt.isGitRepo, true);
    assert.equal(l2Wt.isWorktree, true);
    assert.equal(l2Wt.repoRoot, wt.worktreePath);
    assert.equal(l2Wt.mainRepoRoot, mainRepo);
    assert.equal(l2Wt.branch, "feat/probe-main-root");
    assert.equal(l2Wt.untrackedCount, 1);
    assert.equal(l2Wt.dirtyCount, 1);
    assert.equal(
      spy.calls.length,
      2,
      "L2 full probe on standard linked worktree should spawn only status + for-each-ref",
    );
  } finally {
    rmSync(isolatedMetisHome, { recursive: true, force: true });
    rmSync(mainRepo, { recursive: true, force: true });
  }
});

test("createWorktree invoked from inside a linked worktree places new worktree under main repo directory and reports mainRepoRoot", async () => {
  const mainRepo = initTempRepo("metis-wt-nested-main-");
  const isolatedMetisHome = realpathSync(
    mkdtempSync(join(tmpdir(), "metis-wt-nested-home-")),
  );
  try {
    commitFile(mainRepo, "README.md", "# main\\n", "initial");

    const service = new WorkspaceGitService({
      env: { ...process.env, METIS_HOME: isolatedMetisHome },
    });
    const repoWorktreesDir = join(
      resolveMetisWorktreesDir(isolatedMetisHome),
      basename(mainRepo),
    );

    // First worktree created from mainRepo
    const wt1 = await service.createWorktree({
      cwd: mainRepo,
      branchName: "feat/first",
    });
    assert.equal(wt1.worktreePath, join(repoWorktreesDir, "feat-first"));
    assert.equal(wt1.repoRoot, mainRepo);

    // Advance HEAD on wt1 so we can verify wt2 branches from wt1's HEAD
    const wt1Sha = commitFile(
      wt1.worktreePath,
      "wt1.txt",
      "from wt1\\n",
      "wt1 commit",
    );

    // Second worktree created with cwd = wt1.worktreePath
    const wt2 = await service.createWorktree({
      cwd: wt1.worktreePath,
      branchName: "feat/second",
    });
    assert.equal(
      wt2.worktreePath,
      join(repoWorktreesDir, "feat-second"),
      "worktree created from a linked worktree must still live under <worktreesRoot>/<mainRepoName>",
    );
    assert.equal(wt2.repoRoot, mainRepo);
    assert.equal(wt2.git.isWorktree, true);
    assert.equal(wt2.git.repoRoot, wt2.worktreePath);
    assert.equal(wt2.git.mainRepoRoot, mainRepo);
    assert.equal(wt2.git.headSha, wt1Sha.slice(0, 7));

    // Third worktree created from a subdirectory inside wt1
    const wt1Sub = join(wt1.worktreePath, "nested", "sub");
    mkdirSync(wt1Sub, { recursive: true });
    const wt3 = await service.createWorktree({
      cwd: wt1Sub,
      branchName: "feat/third",
    });
    assert.equal(wt3.worktreePath, join(repoWorktreesDir, "feat-third"));
    assert.equal(wt3.repoRoot, mainRepo);
    assert.equal(wt3.git.mainRepoRoot, mainRepo);
  } finally {
    rmSync(isolatedMetisHome, { recursive: true, force: true });
    rmSync(mainRepo, { recursive: true, force: true });
  }
});

test("GET /api/metis/workspace-git/worktrees supports includeStatus=0/false, short-TTL cache, refresh=1, and invalidates on create/remove/checkout", async () => {
  const mainRepo = initTempRepo("metis-wt-cache-main-");
  const isolatedMetisHome = realpathSync(
    mkdtempSync(join(tmpdir(), "metis-wt-cache-home-")),
  );
  const externalBase = realpathSync(
    mkdtempSync(join(tmpdir(), "metis-wt-cache-ext-")),
  );
  try {
    commitFile(mainRepo, "README.md", "# main\n", "initial");
    git(mainRepo, ["branch", "develop"]);

    let currentTime = 1_760_000_100_000;
    const spy = makeCountingGitRunner();
    const service = new WorkspaceGitService({
      env: { ...process.env, METIS_HOME: isolatedMetisHome },
      runGit: spy.runner,
      now: () => currentTime,
      ttlMs: 2_500,
    });
    const handler = createWorkspaceGitFetchHandler(service);

    const managedWt = await service.createWorktree({
      cwd: mainRepo,
      branchName: "feat/managed-a",
    });
    writeFileSync(join(managedWt.worktreePath, "dirty.txt"), "x\n", "utf8");

    const externalWt = join(externalBase, "ext-a");
    git(mainRepo, [
      "worktree",
      "add",
      "-b",
      "feat/ext-a",
      "--",
      externalWt,
      "HEAD",
    ]);
    writeFileSync(join(externalWt, "ext-dirty.txt"), "y\n", "utf8");

    // 1. Lightweight mode (includeStatus=0): zero `git status` spawns, dirtyCount undefined
    spy.calls.length = 0;
    const fastRes = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_GIT_WORKTREES_PATH}?cwd=${encodeURIComponent(mainRepo)}&includeStatus=0`,
      ),
    );
    assert.equal(fastRes.status, 200);
    const fastBody = (await fastRes.json()) as WorkspaceGitWorktreesWireResponse;
    assert.equal(fastBody.worktrees.length, 3);
    for (const wt of fastBody.worktrees) {
      assert.equal(wt.dirtyCount, undefined);
    }
    assert.equal(
      spy.calls.filter((c) => c.args[0] === "status").length,
      0,
      "includeStatus=0 must skip git status",
    );
    const fastGitCalls = spy.calls.length;
    assert.ok(fastGitCalls > 0);

    // 2. Cache hit for fast mode (includeStatus=false shares same fast cache key)
    currentTime += 500;
    const fastCachedRes = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_GIT_WORKTREES_PATH}?cwd=${encodeURIComponent(mainRepo)}&includeStatus=false`,
      ),
    );
    assert.equal(fastCachedRes.status, 200);
    assert.equal(
      spy.calls.length,
      fastGitCalls,
      "fast mode should hit TTL cache with zero git spawns",
    );

    // 3. Full mode (default includeStatus=true) uses distinct cache key and computes dirtyCount for both managed & external
    spy.calls.length = 0;
    const fullRes = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_GIT_WORKTREES_PATH}?cwd=${encodeURIComponent(mainRepo)}`,
      ),
    );
    assert.equal(fullRes.status, 200);
    const fullBody = (await fullRes.json()) as WorkspaceGitWorktreesWireResponse;
    assert.equal(
      fullBody.worktrees.find((w) => w.path === mainRepo)?.dirtyCount,
      undefined,
    );
    assert.equal(
      fullBody.worktrees.find((w) => w.path === managedWt.worktreePath)
        ?.dirtyCount,
      1,
    );
    assert.equal(
      fullBody.worktrees.find((w) => w.path === externalWt)?.dirtyCount,
      1,
    );
    assert.equal(spy.calls.filter((c) => c.args[0] === "status").length, 2);
    const fullGitCalls = spy.calls.length;

    // 4. Full mode cache hit within TTL
    currentTime += 1_000;
    const fullCached = await service.listWorktrees(mainRepo);
    assert.equal(fullCached.refreshedAt, fullBody.refreshedAt);
    assert.equal(spy.calls.length, fullGitCalls);

    // 5. Manual refresh=1 bypasses cache
    currentTime += 100;
    const refreshedRes = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_GIT_WORKTREES_PATH}?cwd=${encodeURIComponent(mainRepo)}&refresh=1`,
      ),
    );
    assert.equal(refreshedRes.status, 200);
    const refreshedBody =
      (await refreshedRes.json()) as WorkspaceGitWorktreesWireResponse;
    assert.equal(refreshedBody.refreshedAt, currentTime);
    assert.ok(spy.calls.length > fullGitCalls);

    // 6. Cache invalidates immediately on createWorktree
    const wt2 = await service.createWorktree({
      cwd: mainRepo,
      branchName: "feat/managed-b",
    });
    const afterCreate = await service.listWorktrees(mainRepo, {
      includeStatus: false,
    });
    assert.equal(afterCreate.worktrees.length, 4);
    assert.ok(afterCreate.worktrees.some((w) => w.path === wt2.worktreePath));

    // 7. Cache invalidates immediately on checkoutBranch
    await service.checkoutBranch({ cwd: mainRepo, branch: "develop" });
    const afterCheckout = await service.listWorktrees(mainRepo, {
      includeStatus: false,
    });
    assert.equal(
      afterCheckout.worktrees.find((w) => w.path === mainRepo)?.branch,
      "develop",
    );

    // 8. Cache invalidates immediately on removeWorktree
    await service.removeWorktree({
      cwd: mainRepo,
      worktreePath: wt2.worktreePath,
    });
    const afterRemove = await service.listWorktrees(mainRepo, {
      includeStatus: false,
    });
    assert.equal(afterRemove.worktrees.length, 3);
    assert.equal(
      afterRemove.worktrees.some((w) => w.path === wt2.worktreePath),
      false,
    );

    // 9. Cache expires after TTL advances
    const callsBeforeExpiry = spy.calls.length;
    currentTime += 3_000;
    await service.listWorktrees(mainRepo, { includeStatus: false });
    assert.ok(spy.calls.length > callsBeforeExpiry);
  } finally {
    rmSync(isolatedMetisHome, { recursive: true, force: true });
    rmSync(externalBase, { recursive: true, force: true });
    rmSync(mainRepo, { recursive: true, force: true });
  }
});

test("POST /api/metis/workspace-git/worktree supports existingBranch, validates existence, and rejects branches already in use", async () => {
  const mainRepo = initTempRepo("metis-wt-existing-main-");
  const isolatedMetisHome = realpathSync(
    mkdtempSync(join(tmpdir(), "metis-wt-existing-home-")),
  );
  try {
    commitFile(mainRepo, "README.md", "# main\n", "initial");
    git(mainRepo, ["checkout", "-b", "feat/existing-work"]);
    const featureSha = commitFile(
      mainRepo,
      "feature.txt",
      "existing branch commit\n",
      "feature commit",
    );
    git(mainRepo, ["checkout", "main"]);

    const handler = createWorkspaceGitFetchHandler({
      env: { ...process.env, METIS_HOME: isolatedMetisHome },
    });

    // 1. Rejects non-existent local branch with 400 BRANCH_NOT_FOUND
    const missingRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_WORKTREE_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cwd: mainRepo,
          existingBranch: "feat/does-not-exist",
        }),
      }),
    );
    assert.equal(missingRes.status, 400);
    const missingBody = (await missingRes.json()) as {
      ok: boolean;
      code: string;
    };
    assert.equal(missingBody.ok, false);
    assert.equal(missingBody.code, "BRANCH_NOT_FOUND");

    // 2. Rejects branch already checked out in main repo with 409 BRANCH_IN_USE
    const mainInUseRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_WORKTREE_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cwd: mainRepo,
          existingBranch: "main",
        }),
      }),
    );
    assert.equal(mainInUseRes.status, 409);
    const mainInUseBody = (await mainInUseRes.json()) as {
      ok: boolean;
      code: string;
      error: string;
    };
    assert.equal(mainInUseBody.ok, false);
    assert.equal(mainInUseBody.code, "BRANCH_IN_USE");
    assert.match(mainInUseBody.error, /main/);

    // 3. Creates managed worktree checking out existing local branch cleanly
    const okRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_WORKTREE_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cwd: mainRepo,
          existingBranch: "feat/existing-work",
        }),
      }),
    );
    assert.equal(okRes.status, 200);
    const created = (await okRes.json()) as WorkspaceGitWorktreeWireResponse;
    assert.equal(created.ok, true);
    assert.equal(created.branch, "feat/existing-work");
    assert.equal(created.baseRef, "feat/existing-work");
    assert.equal(created.repoRoot, mainRepo);
    assert.equal(
      created.worktreePath,
      join(
        resolveMetisWorktreesDir(isolatedMetisHome),
        basename(mainRepo),
        "feat-existing-work",
      ),
    );
    assert.equal(created.git.branch, "feat/existing-work");
    assert.equal(created.git.headSha, featureSha.slice(0, 7));
    assert.equal(created.git.isWorktree, true);
    assert.equal(created.git.mainRepoRoot, mainRepo);
    assert.equal(existsSync(join(created.worktreePath, "feature.txt")), true);

    // 4. Rejects checking out the same branch again (now checked out in linked worktree) with 409 BRANCH_IN_USE
    const dupInUseRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_WORKTREE_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cwd: mainRepo,
          existingBranch: "feat/existing-work",
        }),
      }),
    );
    assert.equal(dupInUseRes.status, 409);
    const dupInUseBody = (await dupInUseRes.json()) as {
      ok: boolean;
      code: string;
    };
    assert.equal(dupInUseBody.ok, false);
    assert.equal(dupInUseBody.code, "BRANCH_IN_USE");
  } finally {
    rmSync(isolatedMetisHome, { recursive: true, force: true });
    rmSync(mainRepo, { recursive: true, force: true });
  }
});

test("POST /api/metis/workspace-git/worktree/remove supports allowExternal for genuine linked worktrees while enforcing security invariants", async () => {
  const mainRepo = initTempRepo("metis-wt-extrm-main-");
  const isolatedMetisHome = realpathSync(
    mkdtempSync(join(tmpdir(), "metis-wt-extrm-home-")),
  );
  const externalBase = realpathSync(
    mkdtempSync(join(tmpdir(), "metis-wt-extrm-base-")),
  );
  const unrelatedDir = realpathSync(
    mkdtempSync(join(tmpdir(), "metis-wt-extrm-unrelated-")),
  );
  const unrelatedRepo = initTempRepo("metis-wt-extrm-other-repo-");
  try {
    commitFile(mainRepo, "README.md", "# main\n", "initial");
    commitFile(unrelatedRepo, "README.md", "# other\n", "initial");
    writeFileSync(join(unrelatedDir, "keep.txt"), "do not delete\n", "utf8");

    // External worktree #1 (clean) inside its own empty-when-removed parent dir
    const cleanExtParent = join(externalBase, "clean-parent");
    mkdirSync(cleanExtParent, { recursive: true });
    const cleanExtWt = join(cleanExtParent, "ext-clean");
    git(mainRepo, [
      "worktree",
      "add",
      "-b",
      "feat/ext-clean",
      "--",
      cleanExtWt,
      "HEAD",
    ]);

    // External worktree #2 (dirty) inside its own empty-when-removed parent dir
    const dirtyExtParent = join(externalBase, "dirty-parent");
    mkdirSync(dirtyExtParent, { recursive: true });
    const dirtyExtWt = join(dirtyExtParent, "ext-dirty");
    git(mainRepo, [
      "worktree",
      "add",
      "-b",
      "feat/ext-dirty",
      "--",
      dirtyExtWt,
      "HEAD",
    ]);
    writeFileSync(join(dirtyExtWt, "dirty.txt"), "uncommitted\n", "utf8");

    const handler = createWorkspaceGitFetchHandler({
      env: { ...process.env, METIS_HOME: isolatedMetisHome },
    });

    // 1. External worktree rejected with 403 UNMANAGED_WORKTREE when allowExternal is omitted or false
    for (const allowExternal of [undefined, false] as const) {
      const deniedRes = await handler(
        new Request(`http://127.0.0.1${WORKSPACE_GIT_WORKTREE_REMOVE_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            cwd: mainRepo,
            worktreePath: cleanExtWt,
            ...(allowExternal !== undefined ? { allowExternal } : {}),
          }),
        }),
      );
      assert.equal(deniedRes.status, 403);
      const deniedBody = (await deniedRes.json()) as {
        ok: boolean;
        code: string;
      };
      assert.equal(deniedBody.ok, false);
      assert.equal(deniedBody.code, "UNMANAGED_WORKTREE");
      assert.equal(existsSync(cleanExtWt), true);
    }

    // 2. Main repo is NEVER removable even with allowExternal: true and force: true
    const mainDeniedRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_WORKTREE_REMOVE_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cwd: mainRepo,
          worktreePath: mainRepo,
          allowExternal: true,
          force: true,
        }),
      }),
    );
    assert.equal(mainDeniedRes.status, 403);
    const mainDeniedBody = (await mainDeniedRes.json()) as {
      ok: boolean;
      code: string;
    };
    assert.equal(mainDeniedBody.ok, false);
    assert.equal(mainDeniedBody.code, "MAIN_WORKTREE_FORBIDDEN");
    assert.equal(existsSync(mainRepo), true);

    // 3. Arbitrary non-worktree paths are rejected with 404 WORKTREE_NOT_FOUND even with allowExternal: true & force: true
    for (const arbitraryPath of [
      unrelatedDir,
      unrelatedRepo,
      join(externalBase, "non-existent-wt"),
    ]) {
      const badRes = await handler(
        new Request(`http://127.0.0.1${WORKSPACE_GIT_WORKTREE_REMOVE_PATH}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            cwd: mainRepo,
            worktreePath: arbitraryPath,
            allowExternal: true,
            force: true,
          }),
        }),
      );
      assert.equal(badRes.status, 404, `expected 404 for ${arbitraryPath}`);
      const badBody = (await badRes.json()) as { ok: boolean; code: string };
      assert.equal(badBody.ok, false);
      assert.equal(badBody.code, "WORKTREE_NOT_FOUND");
    }
    assert.equal(existsSync(join(unrelatedDir, "keep.txt")), true);
    assert.equal(existsSync(unrelatedRepo), true);

    // 4. Clean external worktree succeeds with allowExternal: true + deleteBranch: true, and preserves external parent dir
    const cleanOkRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_WORKTREE_REMOVE_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cwd: mainRepo,
          worktreePath: cleanExtWt,
          allowExternal: true,
          deleteBranch: true,
        }),
      }),
    );
    assert.equal(cleanOkRes.status, 200);
    const cleanOkBody =
      (await cleanOkRes.json()) as WorkspaceGitWorktreeRemoveWireResponse;
    assert.equal(cleanOkBody.ok, true);
    assert.equal(cleanOkBody.removedPath, cleanExtWt);
    assert.equal(cleanOkBody.branch, "feat/ext-clean");
    assert.equal(cleanOkBody.branchDeleted, true);
    assert.equal(existsSync(cleanExtWt), false);
    assert.equal(
      existsSync(cleanExtParent),
      true,
      "must NEVER rmdir parent directory outside managedRoot",
    );

    // 5. Dirty external worktree refuses with 409 DIRTY_WORKTREE until force: true
    const dirtyRefusedRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_WORKTREE_REMOVE_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cwd: mainRepo,
          worktreePath: dirtyExtWt,
          allowExternal: true,
        }),
      }),
    );
    assert.equal(dirtyRefusedRes.status, 409);
    const dirtyRefusedBody = (await dirtyRefusedRes.json()) as {
      ok: boolean;
      code: string;
      dirtyCount: number;
    };
    assert.equal(dirtyRefusedBody.ok, false);
    assert.equal(dirtyRefusedBody.code, "DIRTY_WORKTREE");
    assert.equal(dirtyRefusedBody.dirtyCount, 1);
    assert.equal(existsSync(dirtyExtWt), true);

    // 6. Dirty external worktree succeeds with allowExternal: true + force: true, preserving external parent dir
    const dirtyForcedRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_GIT_WORKTREE_REMOVE_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cwd: mainRepo,
          worktreePath: dirtyExtWt,
          allowExternal: true,
          force: true,
        }),
      }),
    );
    assert.equal(dirtyForcedRes.status, 200);
    const dirtyForcedBody =
      (await dirtyForcedRes.json()) as WorkspaceGitWorktreeRemoveWireResponse;
    assert.equal(dirtyForcedBody.ok, true);
    assert.equal(dirtyForcedBody.removedPath, dirtyExtWt);
    assert.equal(existsSync(dirtyExtWt), false);
    assert.equal(
      existsSync(dirtyExtParent),
      true,
      "must NEVER rmdir parent directory outside managedRoot",
    );
  } finally {
    rmSync(isolatedMetisHome, { recursive: true, force: true });
    rmSync(externalBase, { recursive: true, force: true });
    rmSync(unrelatedDir, { recursive: true, force: true });
    rmSync(unrelatedRepo, { recursive: true, force: true });
    rmSync(mainRepo, { recursive: true, force: true });
  }
});

test("POST /api/metis/workspace-git/check-paths expands ~ paths while preserving requested key", async () => {
  const fakeHome = mkdtempSync(join(tmpdir(), "metis-checkpaths-home-"));
  const repoDir = join(fakeHome, "demo-repo");
  try {
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, ["init", "-b", "main"]);
    git(repoDir, ["config", "core.autocrlf", "false"]);
    commitFile(repoDir, "README.md", "# demo\n", "init");

    const handler = createWorkspaceGitFetchHandler({
      env: { ...process.env, HOME: fakeHome },
    });
    const res = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_PATHS_CHECK_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ paths: ["~/demo-repo", "~/missing-repo"] }),
      }),
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      results: Record<
        string,
        { exists: boolean; isGitRepo: boolean; branch?: string }
      >;
    };
    assert.equal(body.results["~/demo-repo"]?.exists, true);
    assert.equal(body.results["~/demo-repo"]?.isGitRepo, true);
    assert.equal(body.results["~/demo-repo"]?.branch, "main");
    assert.equal(body.results["~/missing-repo"]?.exists, false);
    assert.equal(body.results["~/missing-repo"]?.isGitRepo, false);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
