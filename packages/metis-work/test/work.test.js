import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  checkpointWork,
  claimWork,
  decideWork,
  evaluate,
  projectKey,
  proposeWork,
  readItem,
  readReceipt,
  releaseWork,
  storePaths,
  submitWork,
  userConfigPath,
  validate,
  writeCycle,
  writeItem,
} from "../lib/index.js";

process.env["METIS_HOME"] = mkdtempSync(
  join(tmpdir(), "metis-work-config-"),
);

function git(root, args) {
  execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
}

function repo() {
  const root = mkdtempSync(join(tmpdir(), "metis-work-repo-"));
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "README.md"), "readme\n");
  writeFileSync(join(root, "proof.txt"), "ok\n");
  writeFileSync(join(root, "src/a.txt"), "a\n");
  git(root, ["init", "-q", "-b", "main"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "user.name", "Test"]);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-qm", "init"]);
  return root;
}

function stateDir() {
  return mkdtempSync(join(tmpdir(), "metis-work-state-"));
}

function opts(store) {
  return { storeRoot: store };
}

function commit(root, message = "test") {
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "--allow-empty", "-m", message]);
}

function item(id, overrides = {}) {
  return {
    schema: 1,
    id,
    title: id,
    area: "harness",
    decision: "proposed",
    owner: "loon",
    opened: "2026-12-01",
    exit: "works",
    check: { kind: "file", path: "proof.txt" },
    evidence: ["README.md"],
    writes: [],
    invalidates: [],
    dependsOn: [],
    ...overrides,
  };
}

function view(root, id, store) {
  const found = evaluate(root, opts(store)).items.find(
    (entry) => entry.item.id === id,
  );
  assert.ok(found, `missing view for ${id}`);
  return found;
}

const passing = {
  run: () => ({ exitCode: 0, output: "ok", durationMs: 1 }),
};
const failing = {
  run: () => ({ exitCode: 1, output: "boom\nsecond line", durationMs: 1 }),
};

function cleanups(...directories) {
  return () => {
    for (const directory of directories) {
      rmSync(directory, { recursive: true, force: true });
    }
  };
}

test("the default host root is ~/.metis", () => {
  const saved = process.env["METIS_HOME"];
  delete process.env["METIS_HOME"];
  try {
    const root = repo();
    const home = join(homedir(), ".metis");
    assert.equal(
      storePaths(root).directory,
      join(home, "work", projectKey(root)),
    );
    assert.equal(userConfigPath(), join(home, "config.toml"));
  } finally {
    process.env["METIS_HOME"] = saved;
  }
});

test("phases follow dependencies and receipts, and go stale with invalidates", () => {
  const root = repo();
  const store = stateDir();
  try {
    writeItem(
      root,
      item("A-1", {
        decision: "accepted",
        writes: ["src"],
        invalidates: ["src"],
      }),
      store,
    );
    writeItem(
      root,
      item("B-1", {
        decision: "accepted",
        dependsOn: ["A-1"],
      }),
      store,
    );
    commit(root);

    assert.equal(view(root, "A-1", store).phase, "ready");
    assert.equal(view(root, "B-1", store).phase, "blocked");
    assert.deepEqual(view(root, "B-1", store).blockedBy, ["A-1"]);

    claimWork(root, "A-1", { actor: "s1", storeRoot: store });
    checkpointWork(root, "A-1", { actor: "s1", storeRoot: store });
    const submitted = submitWork(root, "A-1", {
      actor: "s1",
      runner: passing,
      storeRoot: store,
    });
    assert.equal(submitted.ok, true, submitted.detail);
    assert.equal(view(root, "A-1", store).phase, "done");
    assert.equal(view(root, "B-1", store).phase, "ready");

    writeFileSync(join(root, "src/a.txt"), "changed\n");
    commit(root, "change invalidated path");
    assert.equal(view(root, "A-1", store).phase, "needs-recheck");
    assert.equal(view(root, "B-1", store).phase, "blocked");
  } finally {
    cleanups(root, store)();
  }
});

test("claims are exclusive, worktrees share them, and the budget gate is cumulative", () => {
  const root = repo();
  const store = stateDir();
  const worktree = join(tmpdir(), `metis-work-wt-${Date.now()}`);
  try {
    writeItem(
      root,
      item("A-1", {
        decision: "accepted",
        reviewFiles: 1,
        reviewLines: 100,
      }),
      store,
    );
    commit(root);

    const claim = claimWork(root, "A-1", { actor: "w1", storeRoot: store });
    assert.equal(claim.actor, "w1");
    assert.throws(
      () => claimWork(root, "A-1", { actor: "w2", storeRoot: store }),
      /already claimed/,
    );

    writeFileSync(join(root, "src/x.txt"), "x\n");
    writeFileSync(join(root, "new.txt"), "n\n");
    const result = checkpointWork(root, "A-1", {
      actor: "w1",
      storeRoot: store,
    });
    assert.ok(result.checkpoint.files >= 2);
    assert.equal(result.over, true);
    assert.equal(result.reason, "files");
    assert.equal(view(root, "A-1", store).phase, "checkpointed");

    // One three-line edit must not clear a gate the claim already crossed.
    writeFileSync(join(root, "new.txt"), "n\nm\n");
    const later = checkpointWork(root, "A-1", {
      actor: "w1",
      storeRoot: store,
    });
    assert.equal(later.over, true);

    releaseWork(root, "A-1", opts(store));
    assert.equal(view(root, "A-1", store).phase, "ready");

    git(root, ["worktree", "add", "-q", worktree, "HEAD"]);
    assert.equal(projectKey(root), projectKey(worktree));
    claimWork(root, "A-1", { actor: "w3", storeRoot: store });
    assert.equal(view(worktree, "A-1", store).phase, "claimed");
    releaseWork(root, "A-1", opts(store));
  } finally {
    try {
      git(root, ["worktree", "remove", "--force", worktree]);
    } catch {
      // The worktree may not exist when an assertion failed early.
    }
    cleanups(root, store)();
  }
});

test("submit refuses a missing checkpoint, a dirty tree and paths outside writes", () => {
  const root = repo();
  const store = stateDir();
  try {
    writeItem(
      root,
      item("A-1", {
        decision: "accepted",
        writes: ["src"],
      }),
      store,
    );
    commit(root);
    claimWork(root, "A-1", { actor: "s1", storeRoot: store });

    assert.throws(
      () => submitWork(root, "A-1", { actor: "s1", runner: passing, storeRoot: store }),
      /no checkpoint/,
    );

    checkpointWork(root, "A-1", { actor: "s1", storeRoot: store });
    writeFileSync(join(root, "src/dirty.txt"), "d\n");
    assert.throws(
      () => submitWork(root, "A-1", { actor: "s1", runner: passing, storeRoot: store }),
      /uncommitted changes/,
    );

    commit(root);
    writeFileSync(join(root, "README.md"), "outside\n");
    commit(root, "change outside the write set");
    assert.throws(
      () => submitWork(root, "A-1", { actor: "s1", runner: passing, storeRoot: store }),
      /outside its write set/,
    );
  } finally {
    cleanups(root, store)();
  }
});

test("a failed submit is rejected with an attempt and can be resubmitted", () => {
  const root = repo();
  const store = stateDir();
  try {
    writeItem(
      root,
      item("A-1", {
        decision: "accepted",
        check: { kind: "cmd", run: "anything" },
      }),
      store,
    );
    commit(root);
    claimWork(root, "A-1", { actor: "s1", storeRoot: store });
    checkpointWork(root, "A-1", { actor: "s1", storeRoot: store });

    const first = submitWork(root, "A-1", {
      actor: "s1",
      runner: failing,
      storeRoot: store,
    });
    assert.equal(first.ok, false);
    assert.equal(first.attempt, 1);
    const rejected = view(root, "A-1", store);
    assert.equal(rejected.phase, "rejected");
    assert.match(rejected.submission.detail, /boom/);

    const second = submitWork(root, "A-1", {
      actor: "s1",
      runner: passing,
      storeRoot: store,
    });
    assert.equal(second.ok, true);
    assert.equal(second.attempt, 2);
    assert.equal(view(root, "A-1", store).phase, "done");
    const receipt = readReceipt(root, "A-1", store);
    assert.equal(receipt.via, "runner");
    assert.equal(receipt.principal, "host");
    assert.equal(receipt.attempt, 2);
  } finally {
    cleanups(root, store)();
  }
});

test("a demo check needs an owner-signed artifact", () => {
  const root = repo();
  const store = stateDir();
  try {
    writeItem(
      root,
      item("A-1", {
        decision: "accepted",
        check: { kind: "demo" },
      }),
      store,
    );
    commit(root);
    claimWork(root, "A-1", { actor: "s1", storeRoot: store });
    checkpointWork(root, "A-1", { actor: "s1", storeRoot: store });

    const missing = submitWork(root, "A-1", {
      actor: "s1",
      runner: passing,
      storeRoot: store,
    });
    assert.equal(missing.ok, false);
    assert.match(missing.detail, /artifact/);

    const signed = submitWork(root, "A-1", {
      actor: "s1",
      runner: passing,
      artifact: "proof.txt",
      storeRoot: store,
    });
    assert.equal(signed.ok, true, signed.detail);
    const receipt = readReceipt(root, "A-1", store);
    assert.equal(receipt.via, "owner");
    assert.equal(receipt.artifact, "proof.txt");
  } finally {
    cleanups(root, store)();
  }
});

test("a receipt is bound to the check spec and the integration line", () => {
  const root = repo();
  const store = stateDir();
  try {
    writeItem(root, item("A-1", { decision: "accepted" }), store);
    commit(root);
    claimWork(root, "A-1", { actor: "s1", storeRoot: store });
    checkpointWork(root, "A-1", { actor: "s1", storeRoot: store });
    assert.equal(
      submitWork(root, "A-1", { actor: "s1", runner: passing, storeRoot: store }).ok,
      true,
    );
    const receipt = readReceipt(root, "A-1", store);
    assert.ok(receipt);
    assert.equal(receipt.checkHash.length, 64);

    writeItem(
      root,
      item("A-1", {
        decision: "accepted",
        check: { kind: "grep", path: "proof.txt", pattern: "ok" },
      }),
      store,
    );
    assert.equal(view(root, "A-1", store).phase, "needs-recheck");
  } finally {
    cleanups(root, store)();
  }
});

test("decisions validate exit, check and readiness before writing", () => {
  const root = repo();
  const store = stateDir();
  try {
    writeItem(root, item("A-1", { exit: undefined, check: undefined }), store);
    assert.throws(
      () => decideWork(root, "A-1", "accepted", undefined, opts(store)),
      /no exit criteria/,
    );

    writeItem(root, item("A-2", { dependsOn: ["B-1"] }), store);
    writeItem(root, item("B-1"), store);
    assert.throws(
      () => decideWork(root, "A-2", "accepted", undefined, opts(store)),
      /non-accepted/,
    );
    assert.throws(
      () => decideWork(root, "A-2", "deferred", undefined, opts(store)),
      /needs a reason/,
    );
    decideWork(root, "A-2", "deferred", "later", opts(store));
    assert.equal(readItem(root, "A-2", store)?.decision, "deferred");
    assert.equal(view(root, "A-2", store).phase, "deferred");
  } finally {
    cleanups(root, store)();
  }
});

test("proposals get the next free id and stay proposed", () => {
  const root = repo();
  const store = stateDir();
  try {
    const first = proposeWork(root, { title: "one", area: "ui", prefix: "W" }, opts(store));
    const second = proposeWork(root, { title: "two", area: "ui", prefix: "W" }, opts(store));
    assert.equal(first.id, "W-1");
    assert.equal(second.id, "W-2");
    assert.equal(first.decision, "proposed");
    assert.throws(
      () => claimWork(root, "W-1", { actor: "s1", storeRoot: store }),
      /only accepted/,
    );
  } finally {
    cleanups(root, store)();
  }
});

test("cycle closure and accepted dependencies are checked", () => {
  const root = repo();
  const store = stateDir();
  try {
    writeItem(root, item("A-1", { decision: "accepted" }), store);
    writeItem(root, item("B-1", { decision: "accepted", dependsOn: ["A-1"] }), store);
    writeItem(root, item("C-1", { decision: "accepted", dependsOn: ["D-1"] }), store);
    writeItem(root, item("D-1"), store);
    writeCycle(root, {
      schema: 1,
      id: "2026-12",
      horizon: "H1",
      ids: ["B-1"],
      demo: [],
    }, store);
    commit(root);

    const result = validate(root, opts(store));
    assert.ok(result.problems.some((problem) => /needs A-1/.test(problem.message)));
    assert.ok(
      result.problems.some((problem) => /depends on D-1 \(proposed\)/.test(problem.message)),
    );
  } finally {
    cleanups(root, store)();
  }
});

test("a stale receipt can be reclaimed and submitted again", () => {
  const root = repo();
  const store = stateDir();
  try {
    writeItem(
      root,
      item("A-1", {
        decision: "accepted",
        writes: ["src"],
        invalidates: ["src"],
      }),
      store,
    );
    commit(root);
    claimWork(root, "A-1", { actor: "s1", storeRoot: store });
    checkpointWork(root, "A-1", { actor: "s1", storeRoot: store });
    assert.equal(
      submitWork(root, "A-1", { actor: "s1", runner: passing, storeRoot: store }).ok,
      true,
    );
    releaseWork(root, "A-1", opts(store));

    writeFileSync(join(root, "src/a.txt"), "changed\n");
    commit(root, "move the invalidated path");
    assert.equal(view(root, "A-1", store).phase, "needs-recheck");

    claimWork(root, "A-1", { actor: "s2", storeRoot: store });
    checkpointWork(root, "A-1", { actor: "s2", storeRoot: store });
    assert.equal(
      submitWork(root, "A-1", { actor: "s2", runner: passing, storeRoot: store }).ok,
      true,
    );
    assert.equal(view(root, "A-1", store).phase, "done");
  } finally {
    cleanups(root, store)();
  }
});

test("done follows the integration line, not the worktree HEAD", () => {
  const root = repo();
  const store = stateDir();
  const worktree = join(tmpdir(), `metis-work-wt-done-${Date.now()}`);
  try {
    writeItem(
      root,
      item("A-1", {
        decision: "accepted",
        writes: ["src"],
        invalidates: ["src"],
      }),
      store,
    );
    commit(root);
    claimWork(root, "A-1", { actor: "s1", storeRoot: store });
    checkpointWork(root, "A-1", { actor: "s1", storeRoot: store });
    submitWork(root, "A-1", { actor: "s1", runner: passing, storeRoot: store });
    releaseWork(root, "A-1", opts(store));
    assert.equal(view(root, "A-1", store).phase, "done");

    // A side branch moves its own HEAD but not the integration line.
    git(root, ["worktree", "add", "-q", "-b", "side", worktree, "HEAD"]);
    writeFileSync(join(worktree, "src/a.txt"), "side\n");
    git(worktree, ["add", "-A"]);
    git(worktree, ["commit", "-qm", "side change"]);

    assert.equal(view(worktree, "A-1", store).phase, "done");
    assert.equal(view(root, "A-1", store).phase, "done");
  } finally {
    try {
      git(root, ["worktree", "remove", "--force", worktree]);
    } catch {
      // The worktree may not exist when an assertion failed early.
    }
    cleanups(root, store)();
  }
});

test("an empty store is valid, and a green fixture validates without errors", () => {
  const root = repo();
  const store = stateDir();
  try {
    assert.equal(validate(root, opts(store)).errors, 0);

    writeItem(root, item("A-1", { decision: "accepted" }), store);
    writeCycle(root, {
      schema: 1,
      id: "2026-12",
      horizon: "H1",
      ids: ["A-1"],
      demo: ["just work-status"],
    }, store);
    commit(root);
    const result = validate(root, opts(store));
    assert.equal(result.errors, 0, JSON.stringify(result.problems, null, 2));
  } finally {
    cleanups(root, store)();
  }
});

test("the store lives outside the project and inside the state root", () => {
  const root = repo();
  const store = stateDir();
  try {
    writeItem(root, item("A-1"), store);
    const paths = storePaths(root, store);
    assert.ok(paths.directory.startsWith(store));
    assert.ok(!paths.directory.startsWith(root));
    assert.ok(readFileSync(paths.items + "/A-1.toml", "utf8").includes("schema = 1"));
  } finally {
    cleanups(root, store)();
  }
});
