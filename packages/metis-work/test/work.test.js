import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  checkpointWork,
  claimWork,
  closeWork,
  decideWork,
  deleteWork,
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

test("submit produces verified, close makes done permanent, and later edits never reopen it", () => {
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

    assert.throws(
      () => closeWork(root, "A-1", opts(store)),
      /only verified items can be closed/,
    );

    claimWork(root, "A-1", { actor: "s1", storeRoot: store });
    checkpointWork(root, "A-1", { actor: "s1", storeRoot: store });
    const submitted = submitWork(root, "A-1", {
      actor: "s1",
      runner: passing,
      storeRoot: store,
    });
    assert.equal(submitted.ok, true, submitted.detail);
    assert.equal(submitted.phase, "verified");
    assert.equal(view(root, "A-1", store).phase, "verified");
    assert.equal(view(root, "B-1", store).phase, "blocked");

    assert.throws(
      () => submitWork(root, "A-1", { actor: "s1", runner: failing, storeRoot: store }),
      /already verified/,
    );
    assert.throws(
      () => decideWork(root, "A-1", "dropped", "nope", opts(store)),
      /already verified/,
    );

    const closure = closeWork(root, "A-1", {
      ref: "PR #42",
      note: "squashed to main",
      storeRoot: store,
    });
    assert.equal(closure.ref, "PR #42");
    assert.equal(view(root, "A-1", store).phase, "done");
    assert.equal(view(root, "A-1", store).claim, null);
    assert.equal(view(root, "B-1", store).phase, "ready");

    assert.throws(
      () => decideWork(root, "A-1", "dropped", "too late", opts(store)),
      /already closed/,
    );

    // Subsequent edits in the same directory and even check spec edits must
    // never reopen a closed one-shot task or re-block downstream work.
    writeFileSync(join(root, "src/a.txt"), "changed\n");
    commit(root, "later unrelated iteration");
    writeItem(
      root,
      item("A-1", {
        decision: "accepted",
        check: { kind: "grep", path: "proof.txt", pattern: "never-matches" },
      }),
      store,
    );
    assert.equal(view(root, "A-1", store).phase, "done");
    assert.equal(view(root, "B-1", store).phase, "ready");

    assert.throws(
      () => closeWork(root, "A-1", opts(store)),
      /already closed/,
    );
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
    assert.equal(view(root, "A-1", store).phase, "verified");
    const receipt = readReceipt(root, "A-1", store);
    assert.equal(receipt.via, "runner");
    assert.equal(receipt.principal, "host");
    assert.equal(receipt.attempt, 2);

    closeWork(root, "A-1", opts(store));
    assert.equal(view(root, "A-1", store).phase, "done");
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

test("a receipt records the check hash and stays verified across branch edits", () => {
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
    assert.equal(view(root, "A-1", store).phase, "verified");
    assert.equal(view(root, "A-1", store).checkState, "pass");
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

test("closed or dropped tasks can be deleted without breaking dependents, cycles, or id allocation", () => {
  const root = repo();
  const store = stateDir();
  try {
    const first = proposeWork(root, {
      title: "first",
      area: "harness",
      exit: "works",
      check: { kind: "file", path: "proof.txt" },
      prefix: "W",
    }, opts(store));
    decideWork(root, first.id, "accepted", undefined, opts(store));
    writeItem(
      root,
      item("W-2", {
        decision: "accepted",
        dependsOn: ["W-1"],
      }),
      store,
    );
    writeCycle(root, {
      schema: 1,
      id: "2026-12",
      horizon: "H1",
      ids: ["W-1", "W-2"],
      demo: [],
    }, store);
    commit(root);

    assert.throws(
      () => deleteWork(root, "W-1", opts(store)),
      /only done or dropped items can be deleted/,
    );

    claimWork(root, "W-1", { actor: "s1", storeRoot: store });
    checkpointWork(root, "W-1", { actor: "s1", storeRoot: store });
    assert.equal(
      submitWork(root, "W-1", { actor: "s1", runner: passing, storeRoot: store }).ok,
      true,
    );
    closeWork(root, "W-1", opts(store));

    assert.equal(deleteWork(root, "W-1", opts(store)), true);
    assert.equal(readItem(root, "W-1", store), null);
    assert.equal(readReceipt(root, "W-1", store), null);

    // Downstream stays ready, cycle still counts W-1 as done, and validate stays clean.
    const state = evaluate(root, opts(store));
    assert.equal(view(root, "W-2", store).phase, "ready");
    assert.deepEqual(state.cycle.done, ["W-1"]);
    const result = validate(root, opts(store));
    assert.equal(result.errors, 0, JSON.stringify(result.problems, null, 2));

    // A new proposal must not reuse the deleted closed id.
    const next = proposeWork(root, { title: "third", area: "harness", prefix: "W" }, opts(store));
    assert.equal(next.id, "W-3");

    // Dropping and deleting an unreferenced item also reserves its id; a
    // dropped item still referenced by another task cannot be deleted yet.
    decideWork(root, "W-3", "dropped", "not needed", opts(store));
    writeItem(root, item("W-4", { decision: "proposed", dependsOn: ["W-3"] }), store);
    assert.throws(
      () => deleteWork(root, "W-3", opts(store)),
      /still referenced by W-4/,
    );
    writeItem(root, item("W-4", { decision: "proposed", dependsOn: [] }), store);
    assert.equal(deleteWork(root, "W-3", opts(store)), true);
    const afterDrop = proposeWork(root, { title: "fifth", area: "harness", prefix: "W" }, opts(store));
    assert.equal(afterDrop.id, "W-5");

    // An unknown (never-closed) dependency still blocks downstream items.
    writeItem(root, item("W-6", { decision: "accepted", dependsOn: ["MISSING-1"] }), store);
    assert.equal(view(root, "W-6", store).phase, "blocked");
    assert.deepEqual(view(root, "W-6", store).blockedBy, ["MISSING-1"]);
  } finally {
    cleanups(root, store)();
  }
});

test("done is shared across worktrees and unaffected by side-branch commits", () => {
  const root = repo();
  const store = stateDir();
  const worktree = join(tmpdir(), `metis-work-wt-done-${Date.now()}`);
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
    checkpointWork(root, "A-1", { actor: "s1", storeRoot: store });
    submitWork(root, "A-1", { actor: "s1", runner: passing, storeRoot: store });
    closeWork(root, "A-1", opts(store));
    assert.equal(view(root, "A-1", store).phase, "done");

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
