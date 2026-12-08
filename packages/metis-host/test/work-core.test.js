import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { normalizeRepoPath, parseNumstatZ, parsePorcelainZStatus, pathWithin } from "../lib/work-core/git-probe.js";
import {
  EXPORT_SCHEMA_VERSION,
  FsArtifactStore,
  GitVcsProbe,
  GLOBAL_SPACE_ID,
  isWorkError,
  openWorkEngine,
  SqliteWorkStore,
  WorkEngine,
} from "../lib/work-core/index.js";

const execFileAsync = promisify(execFile);

class FakeClock {
  constructor(initialIso = "2026-12-08T10:00:00.000Z") {
    this.currentMs = Date.parse(initialIso);
  }

  now() {
    return new Date(this.currentMs);
  }

  nowIso() {
    return new Date(this.currentMs).toISOString();
  }

  advanceMs(deltaMs) {
    this.currentMs += deltaMs;
  }
}

async function createTempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function openTempEngine(t, options = {}) {
  const stateRoot = await createTempDir(t, "metis-work-core-state-");
  const clock = options.clock ?? new FakeClock();
  const engine = openWorkEngine({
    stateRoot,
    clock,
    ...options,
  });
  t.after(() => {
    engine.close();
  });
  return { engine, stateRoot, clock };
}

async function runGit(cwd, args) {
  const { stdout, stderr } = await execFileAsync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Metis Test",
      GIT_AUTHOR_EMAIL: "metis-test@example.com",
      GIT_COMMITTER_NAME: "Metis Test",
      GIT_COMMITTER_EMAIL: "metis-test@example.com",
    },
  });
  return { stdout, stderr };
}

async function initTempGitRepo(t, prefix = "metis-work-core-repo-") {
  const repoDir = await createTempDir(t, prefix);
  await runGit(repoDir, ["init", "-b", "main"]);
  await writeFile(join(repoDir, "README.md"), "# Demo Repo\n", "utf8");
  await runGit(repoDir, ["add", "README.md"]);
  await runGit(repoDir, ["commit", "-m", "initial commit"]);
  return repoDir;
}

function assertWorkError(fn, expectedCode, extraCheck) {
  let caught = null;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `expected WorkError(${expectedCode}) to be thrown`);
  assert.equal(
    isWorkError(caught, expectedCode),
    true,
    `expected WorkError(${expectedCode}), got ${caught?.code ?? caught}`,
  );
  if (extraCheck) {
    extraCheck(caught);
  }
  return caught;
}

async function assertWorkErrorAsync(fn, expectedCode, extraCheck) {
  let caught = null;
  try {
    await fn();
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `expected WorkError(${expectedCode}) to be thrown`);
  assert.equal(
    isWorkError(caught, expectedCode),
    true,
    `expected WorkError(${expectedCode}), got ${caught?.code ?? caught}`,
  );
  if (extraCheck) {
    extraCheck(caught);
  }
  return caught;
}

// ---------------------------------------------------------------------------
// 1. Space normalization (global, directory, git + linked worktree)
// ---------------------------------------------------------------------------

test("1. resolves global, non-git directory, and git + linked worktree into normalized spaces", async (t) => {
  const { engine } = await openTempEngine(t);
  const plainDir = await createTempDir(t, "metis-work-core-dir-");
  const repoDir = await initTempGitRepo(t, "metis-work-core-git-");
  const wtParent = await createTempDir(t, "metis-work-core-wt-");
  const linkedWtDir = join(wtParent, "feature-wt");

  await runGit(repoDir, [
    "worktree",
    "add",
    "-b",
    "feat/work-core",
    linkedWtDir,
  ]);
  t.after(async () => {
    await runGit(repoDir, [
      "worktree",
      "remove",
      "--force",
      linkedWtDir,
    ]).catch(() => undefined);
  });

  // Global space
  const globalSpace = await engine.resolveSpace({ global: true });
  assert.equal(globalSpace.id, GLOBAL_SPACE_ID);
  assert.equal(globalSpace.kind, "global");
  assert.equal(globalSpace.rootPath, null);
  assert.equal(globalSpace.gitCommonDir, null);
  const globalAgain = await engine.resolveSpace({});
  assert.equal(globalAgain.id, globalSpace.id);

  // Plain non-git directory space
  const dirSpace = await engine.resolveSpace({
    path: plainDir,
    name: "Notes Workspace",
  });
  assert.equal(dirSpace.kind, "directory");
  assert.equal(dirSpace.name, "Notes Workspace");
  assert.equal(dirSpace.rootPath, await realpath(plainDir));
  assert.equal(dirSpace.gitCommonDir, null);
  const dirAgain = await engine.resolveSpace({ path: plainDir });
  assert.equal(dirAgain.id, dirSpace.id);

  // Git main repo and linked worktree normalize to the exact same git space
  const repoSpace = await engine.resolveSpace({ path: repoDir });
  assert.equal(repoSpace.kind, "git");
  assert.ok(repoSpace.id.startsWith("git-"));
  assert.equal(repoSpace.rootPath, await realpath(repoDir));
  assert.ok(repoSpace.gitCommonDir);
  assert.equal(repoSpace.integrationBranch, "main");

  const wtSubdir = join(linkedWtDir, "nested");
  await mkdir(wtSubdir, { recursive: true });
  const wtSpace = await engine.resolveSpace({ path: wtSubdir });
  assert.equal(wtSpace.id, repoSpace.id);
  assert.equal(wtSpace.gitCommonDir, repoSpace.gitCommonDir);

  const spaces = engine.listSpaces();
  assert.equal(spaces.length, 3);
  assert.deepEqual(spaces.map((s) => s.kind).sort(), [
    "directory",
    "git",
    "global",
  ]);
});

// ---------------------------------------------------------------------------
// 2. Two-level task tree & splitGoal
// ---------------------------------------------------------------------------

test("2. enforces two-level hierarchy, scope inheritance, goal protection, and atomic splitGoal", async (t) => {
  const { engine } = await openTempEngine(t);
  const space = await engine.resolveSpace({ global: true });

  // Unapproved goal -> child starts in inbox
  const unapprovedGoal = engine.createItem({
    spaceId: space.id,
    kind: "goal",
    title: "Draft roadmap",
    why: "Needs triage first",
    goal: "Decide scope",
    principal: "agent",
  });
  assert.equal(unapprovedGoal.state, "inbox");
  const childOfUnapproved = engine.createItem({
    spaceId: space.id,
    kind: "task",
    parentId: unapprovedGoal.id,
    title: "Draft child task",
    principal: "agent",
  });
  assert.equal(childOfUnapproved.state, "inbox");

  // Approved goal -> default in-scope child inherits todo; inScope: false enters inbox
  const goal = engine.createItem({
    spaceId: space.id,
    kind: "goal",
    title: "Launch Work Core",
    why: "Replace legacy ledger",
    goal: "All phase 1 components tested",
    principal: "owner",
    approve: true,
  });
  assert.equal(goal.state, "todo");
  assert.ok(goal.id.startsWith("G-"));

  const inScopeChild = engine.createItem({
    spaceId: space.id,
    kind: "task",
    parentId: goal.id,
    title: "Implement store",
    principal: "agent",
  });
  assert.equal(inScopeChild.state, "todo");
  assert.equal(inScopeChild.parentId, goal.id);

  const outOfScopeChild = engine.createItem({
    spaceId: space.id,
    kind: "task",
    parentId: goal.id,
    title: "Bonus UI polish",
    inScope: false,
    principal: "agent",
  });
  assert.equal(outOfScopeChild.state, "inbox");

  // Reject 3-level nesting: task under task
  assertWorkError(
    () =>
      engine.createItem({
        spaceId: space.id,
        kind: "task",
        parentId: inScopeChild.id,
        title: "Grandchild not allowed",
        principal: "agent",
      }),
    "work/hierarchy-violation",
  );

  // Reject goal under goal
  assertWorkError(
    () =>
      engine.createItem({
        spaceId: space.id,
        kind: "goal",
        parentId: goal.id,
        title: "Sub-goal not allowed",
        principal: "owner",
      }),
    "work/hierarchy-violation",
  );

  // Reject demoting a goal that has children into a child item
  assertWorkError(
    () =>
      engine.editItem(goal.id, {
        parentId: unapprovedGoal.id,
      }),
    "work/hierarchy-violation",
  );

  // Reject deleting a goal while it still has child tasks
  assertWorkError(
    () => engine.deleteItem(goal.id, { principal: "owner" }),
    "work/hierarchy-violation",
    (err) => {
      assert.ok(Array.isArray(err.details.childIds));
      assert.ok(err.details.childIds.includes(inScopeChild.id));
    },
  );

  // splitGoal atomically creates multiple child tasks with intra-group dependencies
  const splitTasks = engine.splitGoal(goal.id, {
    actor: "planner-agent",
    tasks: [
      {
        title: "Design schema",
        why: "Define SQLite tables",
        goal: "Migration v1 ready",
      },
      {
        title: "Write engine",
        dependsOnIndexes: [0],
      },
      {
        title: "Extra research spike",
        dependsOnIndexes: [1],
        inScope: false,
      },
    ],
  });
  assert.equal(splitTasks.length, 3);
  assert.equal(splitTasks[0].parentId, goal.id);
  assert.equal(splitTasks[0].state, "todo");
  assert.deepEqual(splitTasks[0].dependsOn, []);
  assert.deepEqual(splitTasks[1].dependsOn, [splitTasks[0].id]);
  assert.equal(splitTasks[1].state, "todo");
  assert.deepEqual(splitTasks[2].dependsOn, [splitTasks[1].id]);
  assert.equal(splitTasks[2].state, "inbox");

  // splitGoal rolls back atomically on intra-group cycle
  const countBeforeBadSplit = engine.listItems({
    spaceId: space.id,
    includeDone: true,
    includeArchived: true,
  }).length;
  assertWorkError(
    () =>
      engine.splitGoal(goal.id, {
        actor: "planner-agent",
        tasks: [
          { title: "Cyclic A", dependsOnIndexes: [1] },
          { title: "Cyclic B", dependsOnIndexes: [0] },
        ],
      }),
    "work/dependency-cycle",
  );
  const countAfterBadSplit = engine.listItems({
    spaceId: space.id,
    includeDone: true,
    includeArchived: true,
  }).length;
  assert.equal(countAfterBadSplit, countBeforeBadSplit);
});

// ---------------------------------------------------------------------------
// 3. Dependency DAG & blocking readiness gate
// ---------------------------------------------------------------------------

test("3. rejects self and multi-hop dependency cycles and gates startItem until upstream is done", async (t) => {
  const { engine } = await openTempEngine(t);
  const space = await engine.resolveSpace({ global: true });

  const t1 = engine.createItem({
    spaceId: space.id,
    title: "Step 1",
    principal: "owner",
    approve: true,
    reviewPolicy: "auto",
  });
  const t2 = engine.createItem({
    spaceId: space.id,
    title: "Step 2",
    dependsOn: [t1.id],
    principal: "owner",
    approve: true,
  });
  const t3 = engine.createItem({
    spaceId: space.id,
    title: "Step 3",
    dependsOn: [t2.id],
    principal: "owner",
    approve: true,
  });

  // Self-dependency rejected
  assertWorkError(
    () => engine.editItem(t1.id, { dependsOn: [t1.id] }),
    "work/dependency-cycle",
  );

  // Multi-hop cycle t1 -> t3 -> t2 -> t1 rejected
  assertWorkError(
    () => engine.editItem(t1.id, { dependsOn: [t3.id] }),
    "work/dependency-cycle",
  );

  // Starting blocked item throws work/blocked with blockedBy details
  assertWorkError(
    () => engine.startItem(t2.id, { actor: "worker-a" }),
    "work/blocked",
    (err) => {
      assert.deepEqual(err.details.blockedBy, [t1.id]);
    },
  );
  const t2ViewBefore = engine.getItemView(t2.id);
  assert.equal(t2ViewBefore.blocked, true);
  assert.deepEqual(t2ViewBefore.blockedBy, [t1.id]);

  // Complete upstream t1 -> t2 immediately unblocks
  engine.startItem(t1.id, { actor: "worker-a" });
  const delivered = await engine.deliverItem(t1.id, {
    actor: "worker-a",
    summary: "Finished step 1",
    howToExperience: "Run step 2 next",
  });
  assert.equal(delivered.item.state, "done");

  const t2ViewAfter = engine.getItemView(t2.id);
  assert.equal(t2ViewAfter.blocked, false);
  assert.deepEqual(t2ViewAfter.blockedBy, []);

  const startedT2 = engine.startItem(t2.id, { actor: "worker-a" });
  assert.equal(startedT2.state, "in_progress");
});

// ---------------------------------------------------------------------------
// 4. Optional horizontal Batch workflow
// ---------------------------------------------------------------------------

test("4. supports suggestBatch without binding, owner decideBatch accept, shared context, and owner enforcement", async (t) => {
  const { engine } = await openTempEngine(t);
  const space = await engine.resolveSpace({ global: true });

  const a = engine.createItem({
    spaceId: space.id,
    title: "Add timeout to probe A",
    principal: "owner",
    approve: true,
  });
  const b = engine.createItem({
    spaceId: space.id,
    title: "Add timeout to probe B",
    principal: "owner",
    approve: true,
  });

  // Suggesting a batch does NOT bind items yet
  const suggested = engine.suggestBatch({
    spaceId: space.id,
    title: "Unified timeout cleanup",
    rationale: "Both probes share spawn timeout logic",
    sharedApproach: "Extract helper and test edge cases together",
    itemIds: [a.id, b.id],
    proposedBy: "agent-planner",
  });
  assert.equal(suggested.state, "suggested");
  assert.equal(engine.getItem(a.id).batchId, null);
  assert.equal(engine.getItem(b.id).batchId, null);
  assert.deepEqual(engine.getSuggestedBatchItemIds(suggested.id), [
    a.id,
    b.id,
  ]);

  // Non-owner cannot decide a batch
  assertWorkError(
    () =>
      engine.decideBatch(suggested.id, "accept", {
        principal: "agent",
      }),
    "work/owner-required",
  );

  // Owner accepts batch -> binds suggested items and transitions to active
  const active = engine.decideBatch(suggested.id, "accept", {
    principal: "owner",
  });
  assert.equal(active.state, "active");
  assert.equal(engine.getItem(a.id).batchId, active.id);
  assert.equal(engine.getItem(b.id).batchId, active.id);

  // Listing batches and inspecting item detail reveals shared batch context
  const activeBatches = engine.listBatches(space.id, ["active"]);
  assert.equal(activeBatches.length, 1);
  assert.equal(activeBatches[0].id, active.id);
  assert.equal(
    activeBatches[0].sharedApproach,
    "Extract helper and test edge cases together",
  );

  const detailA = engine.getItemDetail(a.id);
  assert.equal(detailA.batch.id, active.id);
  assert.equal(
    detailA.batch.rationale,
    "Both probes share spawn timeout logic",
  );
});

// ---------------------------------------------------------------------------
// 5. Owner boundaries, execution leases, heartbeat, plan & handoff
// ---------------------------------------------------------------------------

test("5. enforces owner permissions, active lease conflict + expiry takeover, heartbeat, updatePlan, and recordHandoff", async (t) => {
  const clock = new FakeClock("2026-12-08T12:00:00.000Z");
  const { engine } = await openTempEngine(t, {
    clock,
    defaultLeaseTtlMs: 60_000,
  });
  const space = await engine.resolveSpace({ global: true });

  const item = engine.createItem({
    spaceId: space.id,
    title: "Implement lease guard",
    reviewPolicy: "human",
    principal: "agent",
  });
  assert.equal(item.state, "inbox");

  // Non-owner blocked from decideItem and deleteItem
  assertWorkError(
    () => engine.decideItem(item.id, "approve", { principal: "agent" }),
    "work/owner-required",
  );
  assertWorkError(
    () => engine.deleteItem(item.id, { principal: "agent" }),
    "work/owner-required",
  );

  // Owner approves item
  const approved = engine.decideItem(item.id, "approve", {
    principal: "owner",
  });
  assert.equal(approved.state, "todo");

  // Actor A acquires lease
  const started = engine.startItem(item.id, {
    actor: "agent-a",
    sessionId: "sess-1",
    ttlMs: 30_000,
  });
  assert.equal(started.state, "in_progress");
  assert.equal(started.lease.actor, "agent-a");
  assert.equal(started.lease.sessionId, "sess-1");

  // Actor B cannot preempt active lease
  assertWorkError(
    () => engine.startItem(item.id, { actor: "agent-b" }),
    "work/leased",
  );

  // Heartbeat extends lease for actor A
  clock.advanceMs(20_000);
  const beat = engine.heartbeat(item.id, {
    actor: "agent-a",
    ttlMs: 30_000,
  });
  assert.equal(beat.lease.heartbeatAt, clock.nowIso());
  assert.equal(
    beat.lease.expiresAt,
    new Date(clock.now().getTime() + 30_000).toISOString(),
  );

  // Still leased at +20s after heartbeat (10s remaining)
  clock.advanceMs(20_000);
  assertWorkError(
    () => engine.startItem(item.id, { actor: "agent-b" }),
    "work/leased",
  );

  // Advance past expiry -> actor B can take over cleanly
  clock.advanceMs(15_000);
  const takenOver = engine.startItem(item.id, {
    actor: "agent-b",
    sessionId: "sess-2",
    ttlMs: 60_000,
  });
  assert.equal(takenOver.lease.actor, "agent-b");
  assert.equal(takenOver.lease.sessionId, "sess-2");

  // updatePlan dynamically updates plan and item verification spec
  const planned = engine.updatePlan(item.id, {
    summary: "Guard lease expiry and verify artifacts",
    steps: [
      { text: "Add expiry check", done: true },
      { text: "Attach verification report", done: false },
    ],
    expectedScope: ["packages/metis-host/src/work-core/engine.ts"],
    estimatedSize: "small",
    verification: {
      kind: "artifact",
      requiredNames: ["report.txt"],
      minCount: 1,
    },
    updatedBy: "agent-b",
  });
  assert.equal(planned.plan.steps.length, 2);
  assert.equal(planned.verification.kind, "artifact");
  assert.deepEqual(planned.verification.requiredNames, ["report.txt"]);

  // recordHandoff: turn_trace keeps lease active, then handoff with releaseLease: true releases to todo
  clock.advanceMs(5_000);
  const trace = engine.recordHandoff(item.id, {
    kind: "turn_trace",
    actor: "agent-b",
    sessionId: "sess-2",
    summary: "Implemented core guard and ran quick check",
    changedPaths: ["packages/metis-host/src/work-core/engine.ts"],
  });
  assert.equal(trace.kind, "turn_trace");
  assert.equal(engine.getItem(item.id).state, "in_progress");
  assert.equal(engine.getItem(item.id).lease.actor, "agent-b");

  clock.advanceMs(5_000);
  const handoff = engine.recordHandoff(item.id, {
    kind: "handoff",
    actor: "agent-b",
    sessionId: "sess-2",
    summary: "Ready for final delivery pass",
    decisions: ["Use injected clock for lease expiry"],
    pitfalls: ["Avoid relying on Date.now() directly"],
    nextStep: "Deliver with report.txt artifact",
    releaseLease: true,
  });
  assert.equal(handoff.kind, "handoff");
  const afterRelease = engine.getItem(item.id);
  assert.equal(afterRelease.state, "todo");
  assert.equal(afterRelease.lease, null);

  // Deliver to enter review, then verify non-owner cannot call reviewDelivery
  engine.startItem(item.id, { actor: "agent-b" });
  const delivered = await engine.deliverItem(item.id, {
    actor: "agent-b",
    summary: "Lease guard complete",
    howToExperience: "Inspect report.txt",
    artifacts: [{ name: "report.txt", content: "all good" }],
  });
  assert.equal(delivered.item.state, "review");

  assertWorkError(
    () =>
      engine.reviewDelivery(item.id, {
        decision: "approve",
        principal: "agent",
      }),
    "work/owner-required",
  );
});

// ---------------------------------------------------------------------------
// 6. Auto-close vs human review, statusOverview, listRecentDone, reopen + relatedTo
// ---------------------------------------------------------------------------

test("6. handles auto-done vs human review reject/approve, recentDone briefings, reopen history retention, and relatedTo", async (t) => {
  const clock = new FakeClock("2026-12-08T08:00:00.000Z");
  const { engine } = await openTempEngine(t, { clock });
  const space = await engine.resolveSpace({ global: true });

  // A) Auto review policy -> completes automatically and does not flood statusOverview active buckets
  const autoItem = engine.createItem({
    spaceId: space.id,
    title: "Auto-verified task",
    reviewPolicy: "auto",
    principal: "owner",
    approve: true,
  });
  engine.startItem(autoItem.id, { actor: "agent-auto" });
  clock.advanceMs(10_000);
  const autoDelivered = await engine.deliverItem(autoItem.id, {
    actor: "agent-auto",
    summary: "Completed auto task",
    howToExperience: "Run the CLI command and see green summary",
  });
  assert.equal(autoDelivered.item.state, "done");
  assert.equal(autoDelivered.delivery.status, "accepted");

  const overview = engine.statusOverview(space.id);
  assert.equal(overview.counts.done, 1);
  assert.equal(overview.recentDoneCount, 1);
  assert.equal(overview.readyTodo.length, 0);
  assert.equal(overview.inProgress.length, 0);
  assert.equal(overview.needsReview.length, 0);
  assert.equal(overview.inbox.length, 0);

  const recentDone = engine.listRecentDone(space.id, 5);
  assert.equal(recentDone.length, 1);
  assert.equal(recentDone[0].id, autoItem.id);
  assert.equal(
    recentDone[0].latestDelivery.howToExperience,
    "Run the CLI command and see green summary",
  );

  // B) Human review policy -> review -> reject -> todo -> redeliver -> approve -> done
  const humanItem = engine.createItem({
    spaceId: space.id,
    title: "Human-reviewed feature",
    reviewPolicy: "human",
    principal: "owner",
    approve: true,
  });
  engine.startItem(humanItem.id, { actor: "agent-h" });
  engine.recordHandoff(humanItem.id, {
    kind: "handoff",
    actor: "agent-h",
    summary: "Initial implementation notes",
    decisions: ["Keep API minimal"],
  });

  clock.advanceMs(10_000);
  const firstDelivery = await engine.deliverItem(humanItem.id, {
    actor: "agent-h",
    summary: "First attempt",
    howToExperience: "Check preview v1",
    artifacts: [{ name: "v1.txt", content: "draft v1" }],
  });
  assert.equal(firstDelivery.item.state, "review");
  assert.equal(firstDelivery.delivery.status, "needs_review");
  assert.equal(firstDelivery.delivery.attempt, 1);

  clock.advanceMs(10_000);
  const rejected = engine.reviewDelivery(humanItem.id, {
    decision: "reject",
    principal: "owner",
    note: "Please add error edge case",
    reviewer: "alice",
  });
  assert.equal(rejected.item.state, "todo");
  assert.equal(rejected.item.stateReason, "Please add error edge case");
  assert.equal(rejected.delivery.status, "rejected");
  assert.equal(rejected.delivery.reviewedBy, "alice");

  // Second delivery and owner approval
  engine.startItem(humanItem.id, { actor: "agent-h" });
  clock.advanceMs(10_000);
  const secondDelivery = await engine.deliverItem(humanItem.id, {
    actor: "agent-h",
    summary: "Second attempt with edge cases",
    howToExperience: "Check preview v2",
    artifacts: [{ name: "v2.txt", content: "final v2" }],
  });
  assert.equal(secondDelivery.item.state, "review");
  assert.equal(secondDelivery.delivery.attempt, 2);

  clock.advanceMs(10_000);
  const approved = engine.reviewDelivery(humanItem.id, {
    decision: "approve",
    principal: "owner",
    note: "Looks solid",
    reviewer: "alice",
  });
  assert.equal(approved.item.state, "done");
  assert.equal(approved.delivery.status, "accepted");

  // C) Reopen from done -> todo preserves 100% of handoffs, deliveries, and artifacts
  clock.advanceMs(10_000);
  const reopened = engine.reopenItem(humanItem.id, {
    reason: "Found regression in production scenario",
    principal: "owner",
  });
  assert.equal(reopened.state, "todo");
  assert.equal(reopened.completedAt, null);
  assert.equal(
    reopened.stateReason,
    "Found regression in production scenario",
  );

  const detail = engine.getItemDetail(humanItem.id);
  assert.equal(detail.handoffs.length, 1);
  assert.equal(detail.handoffs[0].summary, "Initial implementation notes");
  assert.equal(detail.deliveries.length, 2);
  assert.deepEqual(
    detail.deliveries.map((d) => [d.attempt, d.status]),
    [
      [2, "accepted"],
      [1, "rejected"],
    ],
  );
  assert.equal(detail.artifacts.length, 2);
  assert.deepEqual(detail.artifacts.map((a) => a.name).sort(), [
    "v1.txt",
    "v2.txt",
  ]);

  // Follow-up card linked via relatedTo
  const followUp = engine.createItem({
    spaceId: space.id,
    title: "Follow-up investigation card",
    relatedTo: [humanItem.id],
    principal: "agent",
  });
  assert.deepEqual(followUp.relatedTo, [humanItem.id]);
});

// ---------------------------------------------------------------------------
// 7. Host-managed content-addressed Artifact store
// ---------------------------------------------------------------------------

test("7. stores external artifact files by sha256 and serves identical content after source deletion", async (t) => {
  const { engine } = await openTempEngine(t);
  const space = await engine.resolveSpace({ global: true });
  const extDir = await createTempDir(t, "metis-work-core-ext-art-");

  const sourceFile = join(extDir, "demo-report.json");
  const payload = JSON.stringify(
    { ok: true, message: "宿主托管产物验证", values: [1, 2, 3] },
    null,
    2,
  );
  const payloadBytes = Buffer.from(payload, "utf8");
  const expectedSha256 = createHash("sha256")
    .update(payloadBytes)
    .digest("hex");
  await writeFile(sourceFile, payloadBytes);

  const item = engine.createItem({
    spaceId: space.id,
    title: "Produce hosted artifact",
    verification: {
      kind: "artifact",
      requiredNames: ["demo-report.json"],
      minCount: 1,
    },
    principal: "owner",
    approve: true,
  });
  engine.startItem(item.id, { actor: "agent-art" });

  const delivered = await engine.deliverItem(item.id, {
    actor: "agent-art",
    summary: "Delivered JSON report",
    howToExperience: "Read demo-report.json",
    artifacts: [{ name: "demo-report.json", filePath: sourceFile }],
  });
  assert.equal(delivered.item.state, "done");
  assert.equal(delivered.artifacts.length, 1);

  const artifact = delivered.artifacts[0];
  assert.equal(artifact.mimeType, "application/json");
  assert.equal(artifact.sizeBytes, payloadBytes.byteLength);
  assert.equal(artifact.sha256, expectedSha256);
  assert.equal(artifact.sourcePath, sourceFile);

  // Delete the external source file completely
  await unlink(sourceFile);

  // readArtifact and exportArtifact still return byte-identical content
  const readBack = await engine.readArtifact(artifact.id);
  assert.equal(readBack.record.sha256, expectedSha256);
  assert.deepEqual(Buffer.from(readBack.content), payloadBytes);

  const exportDest = join(extDir, "exported", "restored.json");
  const exportedRecord = await engine.exportArtifact(artifact.id, exportDest);
  assert.equal(exportedRecord.id, artifact.id);
  const exportedBytes = await readFile(exportDest);
  assert.deepEqual(exportedBytes, payloadBytes);
});

// ---------------------------------------------------------------------------
// 8. SQLite WAL concurrent transactions across two independent engine instances
// ---------------------------------------------------------------------------

test("8. handles concurrent writes from two independent SqliteWorkStore/WorkEngine instances without SQLITE_BUSY or ID collisions", async (t) => {
  const stateRoot = await createTempDir(t, "metis-work-core-wal-");
  const dbPath = join(stateRoot, "work", "ledger.db");
  const artifactsDir = join(stateRoot, "work", "artifacts");

  const makeInstance = () => {
    const store = new SqliteWorkStore(dbPath, { busyTimeoutMs: 5000 });
    const engine = new WorkEngine({
      store,
      artifacts: new FsArtifactStore(artifactsDir),
      vcs: new GitVcsProbe(),
      verifier: {
        async verify() {
          return {
            status: "passed",
            kind: "none",
            command: null,
            exitCode: null,
            durationMs: 0,
            outputSummary: "ok",
            outputSha256: null,
            gitDiffSummary: null,
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
          };
        },
      },
    });
    return engine;
  };

  const engineA = makeInstance();
  const engineB = makeInstance();
  t.after(() => {
    engineA.close();
    engineB.close();
  });

  const space = await engineA.resolveSpace({ global: true });
  const spaceFromB = await engineB.resolveSpace({ global: true });
  assert.equal(spaceFromB.id, space.id);

  const writesPerEngine = 25;
  const runBatchWrites = async (engine, label) => {
    const createdIds = [];
    for (let i = 0; i < writesPerEngine; i += 1) {
      // Yield between writes so the two engines genuinely interleave on the shared WAL DB.
      await new Promise((resolve) => setImmediate(resolve));
      const created = engine.createItem({
        spaceId: space.id,
        title: `${label} proposal #${i}`,
        tags: [label],
        principal: "agent",
      });
      createdIds.push(created.id);
      engine.editItem(created.id, {
        why: `Updated concurrently by ${label} iteration ${i}`,
      });
    }
    return createdIds;
  };

  const [idsA, idsB] = await Promise.all([
    runBatchWrites(engineA, "engine-a"),
    runBatchWrites(engineB, "engine-b"),
  ]);

  const allIds = [...idsA, ...idsB];
  const uniqueIds = new Set(allIds);
  assert.equal(allIds.length, writesPerEngine * 2);
  assert.equal(
    uniqueIds.size,
    writesPerEngine * 2,
    "must have zero ID collisions",
  );

  const numericIds = allIds
    .map((id) => Number(id.replace("T-", "")))
    .sort((a, b) => a - b);
  assert.deepEqual(
    numericIds,
    Array.from({ length: writesPerEngine * 2 }, (_, idx) => idx + 1),
  );

  // Verify both instances observe the exact same committed state
  const listA = engineA.listItems({
    spaceId: space.id,
    includeArchived: true,
  });
  const listB = engineB.listItems({
    spaceId: space.id,
    includeArchived: true,
  });
  assert.equal(listA.length, writesPerEngine * 2);
  assert.equal(listB.length, writesPerEngine * 2);
  assert.deepEqual(
    listA.map((item) => [item.id, item.intent.why]),
    listB.map((item) => [item.id, item.intent.why]),
  );
});

// ---------------------------------------------------------------------------
// 9. FTS5 trigram + short-term LIKE fallback Chinese/English search
// ---------------------------------------------------------------------------

test("9. searches English, 3+ char CJK via FTS5, 2-char CJK via LIKE fallback, ID prefix, handoff/delivery text, and state/tag filters", async (t) => {
  const { engine } = await openTempEngine(t);
  const space = await engine.resolveSpace({ global: true });

  const t1 = engine.createItem({
    spaceId: space.id,
    title: "Refactor telemetry pipeline",
    why: "Improve observability across workers",
    goal: "Zero dropped spans",
    tags: ["backend", "perf"],
    principal: "owner",
    approve: true,
  });

  const t2 = engine.createItem({
    spaceId: space.id,
    title: "重构异步验证器流程",
    why: "保证隔离工作树能够安全清理",
    goal: "交付验收全部通过",
    tags: ["core", "中文标签"],
    principal: "owner",
    approve: true,
  });
  engine.startItem(t2.id, { actor: "agent-search" });
  engine.recordHandoff(t2.id, {
    kind: "handoff",
    actor: "agent-search",
    summary: "已定位锁表根因：WAL 并发提交需要开启重试",
    decisions: ["保留短词降级通道"],
  });
  await engine.deliverItem(t2.id, {
    actor: "agent-search",
    summary: "完成异步校验并产出交付证据",
    howToExperience: "运行测试套件查看验收报告",
  });

  const t3 = engine.createItem({
    spaceId: space.id,
    title: "Draft UI card layout",
    tags: ["ui"],
    principal: "agent",
  });
  assert.equal(t3.state, "inbox");

  // English long term (FTS5 trigram)
  const enHits = engine.search({ spaceId: space.id, query: "telemetry" });
  assert.deepEqual(
    enHits.map((h) => h.item.id),
    [t1.id],
  );
  assert.ok(enHits[0].matchedIn.includes("title"));

  // Chinese 3+ char term (FTS5 trigram)
  const zhLongHits = engine.search({ spaceId: space.id, query: "验证器" });
  assert.deepEqual(
    zhLongHits.map((h) => h.item.id),
    [t2.id],
  );
  assert.ok(zhLongHits[0].matchedIn.includes("title"));

  // Chinese 2-char short term ("验收" -> safe LIKE fallback)
  const zhShortHits = engine.search({ spaceId: space.id, query: "验收" });
  assert.deepEqual(
    zhShortHits.map((h) => h.item.id),
    [t2.id],
  );
  assert.ok(
    zhShortHits[0].matchedIn.includes("goal")
      || zhShortHits[0].matchedIn.includes("delivery"),
  );

  // Exact and prefix ID match ("T-1", "T-")
  const exactIdHits = engine.search({ spaceId: space.id, query: t1.id });
  assert.equal(exactIdHits[0].item.id, t1.id);

  const prefixIdHits = engine.search({ spaceId: space.id, query: "T-" });
  assert.equal(prefixIdHits.length, 3);

  // Match inside handoff text
  const handoffHits = engine.search({ spaceId: space.id, query: "锁表根因" });
  assert.deepEqual(
    handoffHits.map((h) => h.item.id),
    [t2.id],
  );
  assert.ok(handoffHits[0].matchedIn.includes("handoff"));

  // Match inside delivery text
  const deliveryHits = engine.search({
    spaceId: space.id,
    query: "交付证据",
  });
  assert.deepEqual(
    deliveryHits.map((h) => h.item.id),
    [t2.id],
  );
  assert.ok(deliveryHits[0].matchedIn.includes("delivery"));

  // State and tag filters
  const doneOnly = engine.search({
    spaceId: space.id,
    query: "T-",
    states: ["done"],
  });
  assert.deepEqual(
    doneOnly.map((h) => h.item.id),
    [t2.id],
  );

  const tagFiltered = engine.search({
    spaceId: space.id,
    query: "T-",
    tags: ["backend", "perf"],
  });
  assert.deepEqual(
    tagFiltered.map((h) => h.item.id),
    [t1.id],
  );
});

// ---------------------------------------------------------------------------
// 10. Async verifier, Git probe edge fixes, unexpected verifier error safety, and exportSpace
// ---------------------------------------------------------------------------

test("10a. parsePorcelainZStatus, parseNumstatZ, normalizeRepoPath, and pathWithin handle edge cases safely", () => {
  // Rename record in porcelain -z: "R  new.txt\0old.txt\0" must NOT strip first 3 chars of old.txt
  const porcelain = "R  src/renamed.ts\0src/original.ts\0M  README.md\0?? untracked/file.txt\0";
  assert.deepEqual(parsePorcelainZStatus(porcelain), [
    "src/renamed.ts",
    "src/original.ts",
    "README.md",
    "untracked/file.txt",
  ]);

  // Copy record preserves both paths as well
  assert.deepEqual(parsePorcelainZStatus("C  dest.txt\0ab\0"), [
    "dest.txt",
    "ab",
  ]);

  // Numstat -z with rename entry
  const numstat = "10\t2\tsrc/app.ts\x005\t1\t\x00src/old.ts\x00src/new.ts\x00";
  assert.deepEqual(parseNumstatZ(numstat), {
    filesChanged: 2,
    insertions: 15,
    deletions: 3,
    files: ["src/app.ts", "src/new.ts"],
  });

  // pathWithin rejects empty, root, ".", "..", absolute, and traversal escapes
  assert.equal(normalizeRepoPath(""), null);
  assert.equal(normalizeRepoPath("/"), null);
  assert.equal(normalizeRepoPath("."), null);
  assert.equal(normalizeRepoPath(".."), null);
  assert.equal(normalizeRepoPath("../secret.txt"), null);
  assert.equal(normalizeRepoPath("/etc/passwd"), null);
  assert.equal(normalizeRepoPath("C:\\Windows\\win.ini"), null);

  assert.equal(pathWithin("src/index.ts", ""), false);
  assert.equal(pathWithin("src/index.ts", "/"), false);
  assert.equal(pathWithin("src/index.ts", "."), false);
  assert.equal(pathWithin("src/index.ts", ".."), false);
  assert.equal(pathWithin("../src/index.ts", "src"), false);
  assert.equal(pathWithin("src2/index.ts", "src"), false);
  assert.equal(pathWithin("src/index.ts", "src"), true);
  assert.equal(pathWithin("./src/nested/a.ts", "src/"), true);
});

test("10b. real git verifier runs in isolated worktree, cleans it up, computes merge-base diff, and blocks dirty tree", async (t) => {
  const repoDir = await initTempGitRepo(t, "metis-work-core-verify-");
  const { engine } = await openTempEngine(t);
  const space = await engine.resolveSpace({ path: repoDir });
  assert.equal(space.kind, "git");
  assert.equal(space.integrationBranch, "main");

  // Create feature branch with committed changes relative to main
  await runGit(repoDir, ["checkout", "-b", "feat/verify-demo"]);
  await writeFile(
    join(repoDir, "feature.txt"),
    "line 1\nline 2\nline 3\n",
    "utf8",
  );
  await runGit(repoDir, ["add", "feature.txt"]);
  await runGit(repoDir, ["commit", "-m", "add feature file"]);

  const item = engine.createItem({
    spaceId: space.id,
    title: "Verify git delivery in isolated worktree",
    verification: {
      kind: "git",
      command: "node -e \"console.log(process.cwd())\"",
      isolated: true,
      allowDirty: false,
    },
    principal: "owner",
    approve: true,
  });
  engine.startItem(item.id, { actor: "git-agent" });

  // Dirty working tree must be rejected when !allowDirty and report dirty filenames
  const dirtyFile = join(repoDir, "uncommitted-scratch.txt");
  await writeFile(dirtyFile, "dirty content\n", "utf8");

  const dirtyDelivery = await engine.deliverItem(item.id, {
    actor: "git-agent",
    summary: "Attempt with dirty tree",
    howToExperience: "Should fail dirty check",
  });
  assert.equal(dirtyDelivery.item.state, "in_progress");
  assert.equal(dirtyDelivery.delivery.status, "verification_failed");
  assert.equal(dirtyDelivery.delivery.verification.status, "failed");
  assert.ok(
    dirtyDelivery.delivery.verification.outputSummary.includes(
      "uncommitted-scratch.txt",
    ),
    `expected dirty filename in summary, got: ${dirtyDelivery.delivery.verification.outputSummary}`,
  );

  // Clean up dirty file -> isolated verification succeeds
  await unlink(dirtyFile);

  const cleanDelivery = await engine.deliverItem(item.id, {
    actor: "git-agent",
    summary: "Clean delivery on feature branch",
    howToExperience: "Inspect feature.txt",
  });
  assert.equal(cleanDelivery.item.state, "done");
  assert.equal(cleanDelivery.delivery.status, "accepted");

  const v = cleanDelivery.delivery.verification;
  assert.equal(v.status, "passed");
  assert.equal(v.exitCode, 0);
  assert.ok(v.gitDiffSummary);
  assert.equal(v.gitDiffSummary.isolated, true);
  assert.equal(v.gitDiffSummary.baseRef, "main");
  assert.equal(v.gitDiffSummary.filesChanged, 1);
  assert.equal(v.gitDiffSummary.insertions, 3);
  assert.equal(v.gitDiffSummary.deletions, 0);
  assert.deepEqual(v.gitDiffSummary.files, ["feature.txt"]);

  // Confirm the command actually ran in an isolated directory (not repoDir itself)
  const reportedCwd = v.outputSummary.trim();
  assert.notEqual(reportedCwd, await realpath(repoDir));

  // Confirm git worktree list has only the main repository (ephemeral worktree thoroughly cleaned)
  const { stdout: wtList } = await runGit(repoDir, [
    "worktree",
    "list",
    "--porcelain",
  ]);
  const worktreeEntries = wtList
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "));
  assert.equal(
    worktreeEntries.length,
    1,
    `expected ephemeral worktree to be cleaned up, got:\n${wtList}`,
  );
});

test("10c. unexpected verifier throw records verification_failed safely without deadlocking and exportSpace outputs complete JSON/Markdown", async (t) => {
  const { engine } = await openTempEngine(t, {
    verifier: {
      async verify() {
        throw new Error("simulated verifier crash");
      },
    },
  });
  const space = await engine.resolveSpace({ global: true });

  const goal = engine.createItem({
    spaceId: space.id,
    kind: "goal",
    title: "Exportable Goal",
    why: "Validate snapshot export",
    goal: "Both JSON and Markdown include full context",
    principal: "owner",
    approve: true,
  });

  const task = engine.createItem({
    spaceId: space.id,
    kind: "task",
    parentId: goal.id,
    title: "Task with crashing verifier",
    why: "Ensure deliverItem never hangs in verifying",
    goal: "Safely transition delivery to verification_failed",
    tags: ["resilience"],
    verification: { kind: "command", run: "echo test" },
    principal: "agent",
  });

  const batch = engine.createBatch({
    spaceId: space.id,
    title: "Resilience Batch",
    rationale: "Group safety checks",
    sharedApproach: "Fail closed without corrupting state",
    itemIds: [task.id],
    principal: "owner",
  });

  engine.startItem(task.id, { actor: "agent-crash" });
  engine.recordHandoff(task.id, {
    kind: "handoff",
    actor: "agent-crash",
    summary: "Prepared delivery before verifier crash",
    nextStep: "Retry after fixing verifier",
  });

  // Verifier throws unexpectedly -> deliverItem must NOT leave delivery stuck in "verifying"
  const crashed = await engine.deliverItem(task.id, {
    actor: "agent-crash",
    summary: "Attempt with crashing verifier",
    howToExperience: "Check error outputSummary",
    artifacts: [{ name: "log.txt", content: "pre-crash log" }],
  });
  assert.equal(crashed.item.state, "in_progress");
  assert.equal(crashed.delivery.status, "verification_failed");
  assert.equal(crashed.delivery.verification.status, "error");
  assert.ok(
    crashed.delivery.verification.outputSummary.includes(
      "simulated verifier crash",
    ),
  );
  assert.ok(crashed.delivery.finalizedAt);

  // Verify persisted state is not stuck in verifying
  const detail = engine.getItemDetail(task.id);
  assert.equal(detail.item.state, "in_progress");
  assert.equal(detail.deliveries.length, 1);
  assert.equal(detail.deliveries[0].status, "verification_failed");

  // exportSpace: JSON format
  const jsonText = engine.exportSpace(space.id, "json");
  const parsed = JSON.parse(jsonText);
  assert.equal(parsed.schemaVersion, EXPORT_SCHEMA_VERSION);
  assert.equal(parsed.space.id, space.id);
  assert.equal(parsed.batches.length, 1);
  assert.equal(parsed.batches[0].id, batch.id);
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.handoffs.length, 1);
  assert.equal(parsed.deliveries.length, 1);
  assert.equal(parsed.artifacts.length, 1);

  // exportSpace: Markdown format
  const mdText = engine.exportSpace(space.id, "markdown");
  assert.ok(mdText.includes(`# Work Space: ${space.name}`));
  assert.ok(mdText.includes("## 批次 (Batches)"));
  assert.ok(mdText.includes(batch.id));
  assert.ok(mdText.includes(goal.id));
  assert.ok(mdText.includes(task.id));
  assert.ok(mdText.includes("Prepared delivery before verifier crash"));
  assert.ok(mdText.includes("Attempt with crashing verifier"));
  assert.ok(mdText.includes("Check error outputSummary"));
});

// ---------------------------------------------------------------------------
// 11. Regression tests: reopen owner check, batch persistence, concurrent delivery, active-only batch linking
// ---------------------------------------------------------------------------

test("11a. reopenItem enforces owner principal and rejects agent principal", async (t) => {
  const { engine } = await openTempEngine(t);
  const space = await engine.resolveSpace({ global: true });

  const item = engine.createItem({
    spaceId: space.id,
    title: "Completed item guarded against agent reopen",
    principal: "owner",
    approve: true,
  });
  engine.startItem(item.id, { actor: "agent-1" });
  await engine.deliverItem(item.id, {
    actor: "agent-1",
    summary: "Finished work",
    howToExperience: "Check result",
  });
  assert.equal(engine.getItem(item.id).state, "done");

  assertWorkError(
    () =>
      engine.reopenItem(item.id, {
        reason: "Agent should not reopen",
        principal: "agent",
      }),
    "work/owner-required",
  );
  assert.equal(engine.getItem(item.id).state, "done");

  const reopened = engine.reopenItem(item.id, {
    reason: "Owner confirmed regression",
    principal: "owner",
  });
  assert.equal(reopened.state, "todo");
});

test("11b. suggestBatch persists candidate itemIds across fresh SqliteWorkStore + WorkEngine reopen", async (t) => {
  const stateRoot = await createTempDir(t, "metis-work-core-batch-persist-");
  const dbPath = join(stateRoot, "work", "ledger.db");
  const artifactsDir = join(stateRoot, "work", "artifacts");

  const createEngine = () => {
    const store = new SqliteWorkStore(dbPath);
    return new WorkEngine({
      store,
      artifacts: new FsArtifactStore(artifactsDir),
      vcs: new GitVcsProbe(),
      verifier: {
        async verify() {
          return {
            status: "passed",
            kind: "none",
            command: null,
            exitCode: null,
            durationMs: 0,
            outputSummary: "ok",
            outputSha256: null,
            gitDiffSummary: null,
            startedAt: new Date().toISOString(),
            finishedAt: new Date().toISOString(),
          };
        },
      },
    });
  };

  const engine1 = createEngine();
  const space = await engine1.resolveSpace({ global: true });
  const a = engine1.createItem({
    spaceId: space.id,
    title: "Candidate task A",
    principal: "owner",
    approve: true,
  });
  const b = engine1.createItem({
    spaceId: space.id,
    title: "Candidate task B",
    principal: "owner",
    approve: true,
  });

  const suggested = engine1.suggestBatch({
    spaceId: space.id,
    title: "Persisted suggested batch",
    rationale: "Survives process restart",
    sharedApproach: "Share helper module",
    itemIds: [a.id, b.id],
    proposedBy: "agent-planner",
  });
  assert.deepEqual(suggested.suggestedItemIds, [a.id, b.id]);
  engine1.close();

  // Reopen a brand-new SqliteWorkStore + WorkEngine on the same DB file
  const engine2 = createEngine();
  t.after(() => engine2.close());

  assert.deepEqual(engine2.getSuggestedBatchItemIds(suggested.id), [a.id, b.id]);
  assert.deepEqual(engine2.getBatch(suggested.id)?.suggestedItemIds, [a.id, b.id]);

  const accepted = engine2.decideBatch(suggested.id, "accept", {
    principal: "owner",
  });
  assert.equal(accepted.state, "active");
  assert.equal(accepted.suggestedItemIds, undefined);
  assert.deepEqual(engine2.getSuggestedBatchItemIds(suggested.id), []);
  assert.equal(engine2.getItem(a.id).batchId, accepted.id);
  assert.equal(engine2.getItem(b.id).batchId, accepted.id);
});

test("11c. concurrent state change during async verification finalizes delivery cleanly and preserves concurrent state", async (t) => {
  let releaseVerify;
  let notifyVerifyStarted;
  const verifyStarted = new Promise((resolve) => {
    notifyVerifyStarted = resolve;
  });
  const verifyGate = new Promise((resolve) => {
    releaseVerify = resolve;
  });

  const { engine } = await openTempEngine(t, {
    verifier: {
      async verify() {
        notifyVerifyStarted();
        await verifyGate;
        return {
          status: "passed",
          kind: "command",
          command: "echo ok",
          exitCode: 0,
          durationMs: 12,
          outputSummary: "verification command passed",
          outputSha256: null,
          gitDiffSummary: null,
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
        };
      },
    },
  });

  const space = await engine.resolveSpace({ global: true });
  const item = engine.createItem({
    spaceId: space.id,
    title: "Item deferred mid-verification",
    verification: { kind: "command", run: "echo ok" },
    principal: "owner",
    approve: true,
  });
  engine.startItem(item.id, { actor: "agent-race" });

  const deliveryPromise = engine.deliverItem(item.id, {
    actor: "agent-race",
    summary: "Attempt interrupted by defer",
    howToExperience: "Check delivery finalization",
  });

  await verifyStarted;

  // Owner defers the item concurrently while verification is running
  const deferred = engine.decideItem(item.id, "defer", {
    principal: "owner",
    reason: "Deprioritized mid-flight",
  });
  assert.equal(deferred.state, "deferred");

  releaseVerify();
  const result = await deliveryPromise;

  assert.equal(result.item.state, "deferred");
  assert.equal(result.item.stateReason, "Deprioritized mid-flight");
  assert.equal(result.delivery.status, "verification_failed");
  assert.ok(result.delivery.finalizedAt);
  assert.ok(
    result.delivery.verification.outputSummary.includes("deferred"),
    `expected diagnostic note mentioning concurrent state, got: ${result.delivery.verification.outputSummary}`,
  );

  // Confirm persisted state matches and delivery is not stuck in "verifying"
  const detail = engine.getItemDetail(item.id);
  assert.equal(detail.item.state, "deferred");
  assert.equal(detail.item.stateReason, "Deprioritized mid-flight");
  assert.equal(detail.deliveries.length, 1);
  assert.equal(detail.deliveries[0].status, "verification_failed");
  assert.ok(detail.deliveries[0].finalizedAt);
});

test("11d. linking items to suggested or dismissed batches is rejected", async (t) => {
  const { engine } = await openTempEngine(t);
  const space = await engine.resolveSpace({ global: true });

  const item = engine.createItem({
    spaceId: space.id,
    title: "Task to assign",
    principal: "owner",
    approve: true,
  });

  const suggested = engine.suggestBatch({
    spaceId: space.id,
    title: "Suggested batch",
    rationale: "Not accepted yet",
    sharedApproach: "TBD",
    proposedBy: "agent-1",
  });

  const dismissed = engine.suggestBatch({
    spaceId: space.id,
    title: "Dismissed batch",
    rationale: "Will be dismissed",
    sharedApproach: "TBD",
    proposedBy: "agent-1",
  });
  engine.decideBatch(dismissed.id, "dismiss", { principal: "owner" });

  // assignBatch rejects suggested & dismissed
  assertWorkError(
    () => engine.assignBatch([item.id], suggested.id),
    "work/invalid-input",
  );
  assertWorkError(
    () => engine.assignBatch([item.id], dismissed.id),
    "work/invalid-input",
  );

  // createItem and editItem also reject linking to suggested & dismissed batches
  assertWorkError(
    () =>
      engine.createItem({
        spaceId: space.id,
        title: "Created in suggested batch",
        batchId: suggested.id,
        principal: "owner",
      }),
    "work/invalid-input",
  );
  assertWorkError(
    () => engine.editItem(item.id, { batchId: dismissed.id }),
    "work/invalid-input",
  );

  assert.equal(engine.getItem(item.id).batchId, null);

  // Accepting the suggested batch allows assigning the item
  engine.decideBatch(suggested.id, "accept", { principal: "owner" });
  const assigned = engine.assignBatch([item.id], suggested.id);
  assert.equal(assigned[0].batchId, suggested.id);
});
