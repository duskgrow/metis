import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { handleBridgeRequest } from "../lib/work-cli-bridge.js";

const bridgeScriptPath = fileURLToPath(
  new URL("../lib/work-cli-bridge.js", import.meta.url),
);

async function createTempDir(t, prefix) {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function runBridgeRaw(stdinText, scriptPath = bridgeScriptPath) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [scriptPath], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk) => stderrChunks.push(chunk));
    child.on("error", rejectPromise);
    child.on("close", (code, signal) => {
      resolvePromise({
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
    child.stdin.end(stdinText, "utf8");
  });
}

async function callBridge(payload, scriptPath = bridgeScriptPath) {
  const result = await runBridgeRaw(JSON.stringify(payload), scriptPath);
  assert.equal(
    result.code,
    0,
    `bridge exited with code ${result.code}; stderr: ${result.stderr}`,
  );
  const trimmed = result.stdout.trim();
  assert.ok(trimmed.length > 0, "bridge stdout must not be empty");
  assert.equal(
    trimmed.includes("\n"),
    false,
    `bridge stdout must be a single JSON line, got: ${result.stdout}`,
  );
  return JSON.parse(trimmed);
}

test("bridge subprocess covers space, item CRUD, search, batch, export, drop, and reopen", async (t) => {
  const stateRoot = await createTempDir(t, "metis-work-bridge-state-");
  const projectDir = await createTempDir(t, "metis-work-bridge-proj-");

  // 1. Resolve project space via cwd
  const resolved = await callBridge({
    stateRoot,
    method: "work/space",
    request: { action: "resolve", cwd: projectDir, name: "Bridge Demo" },
  });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.value.action, "resolve");
  assert.equal(resolved.value.space.name, "Bridge Demo");
  const spaceId = resolved.value.space.id;

  // List & get spaces (also verifies method without leading "work/")
  const listedSpaces = await callBridge({
    stateRoot,
    method: "space",
    request: { action: "list" },
  });
  assert.equal(listedSpaces.ok, true);
  assert.ok(listedSpaces.value.spaces.some((s) => s.id === spaceId));

  const gotSpace = await callBridge({
    stateRoot,
    method: "work/space",
    request: { action: "get", spaceId },
  });
  assert.equal(gotSpace.ok, true);
  assert.equal(gotSpace.value.space.id, spaceId);

  // 2. Add item with owner direct approve: true -> lands in todo
  const added1 = await callBridge({
    stateRoot,
    method: "work/add",
    request: {
      spaceId,
      title: "Build offline work CLI bridge",
      why: "Enable offline ledger operations without booting Host",
      goal: "Zero-dsh stdin/stdout JSON bridge",
      tags: ["cli", "bridge"],
      priority: "p1",
      approve: true,
    },
  });
  assert.equal(added1.ok, true);
  assert.equal(added1.value.state, "todo");
  const item1Id = added1.value.id;

  // Add second item into inbox
  const added2 = await callBridge({
    stateRoot,
    method: "work/add",
    request: {
      cwd: projectDir,
      title: "Follow-up polish item",
      tags: ["cli"],
    },
  });
  assert.equal(added2.ok, true);
  assert.equal(added2.value.state, "inbox");
  const item2Id = added2.value.id;

  // 3. Status & list & show
  const status = await callBridge({
    stateRoot,
    method: "status",
    request: { spaceId, recentDoneLimit: 5 },
  });
  assert.equal(status.ok, true);
  assert.equal(status.value.space.id, spaceId);
  assert.equal(status.value.counts.todo, 1);
  assert.equal(status.value.counts.inbox, 1);
  assert.deepEqual(status.value.recentDone, []);

  const listAll = await callBridge({
    stateRoot,
    method: "work/list",
    request: { spaceId },
  });
  assert.equal(listAll.ok, true);
  assert.equal(listAll.value.length, 2);

  const listTodo = await callBridge({
    stateRoot,
    method: "work/list",
    request: { spaceId, states: ["todo"], limit: 1 },
  });
  assert.equal(listTodo.ok, true);
  assert.equal(listTodo.value.length, 1);
  assert.equal(listTodo.value[0].id, item1Id);

  const shown = await callBridge({
    stateRoot,
    method: "work/show",
    request: { itemId: item1Id },
  });
  assert.equal(shown.ok, true);
  assert.equal(shown.value.item.id, item1Id);
  assert.equal(shown.value.item.intent.title, "Build offline work CLI bridge");

  // 4. Edit
  const edited = await callBridge({
    stateRoot,
    method: "work/edit",
    request: {
      itemId: item1Id,
      title: "Build offline work CLI bridge v2",
      tags: ["cli", "bridge", "sqlite"],
    },
  });
  assert.equal(edited.ok, true);
  assert.equal(edited.value.intent.title, "Build offline work CLI bridge v2");
  assert.deepEqual(edited.value.intent.tags, ["cli", "bridge", "sqlite"]);

  // 5. Search
  const searchRes = await callBridge({
    stateRoot,
    method: "work/search",
    request: { spaceId, query: "offline" },
  });
  assert.equal(searchRes.ok, true);
  assert.ok(searchRes.value.some((hit) => hit.item.id === item1Id));

  // 6. Batch lifecycle (suggest -> decide -> assign -> list -> get -> create)
  const suggested = await callBridge({
    stateRoot,
    method: "work/batch",
    request: {
      action: "suggest",
      spaceId,
      title: "CLI Batch",
      rationale: "Ship CLI bridge together",
      itemIds: [item1Id, item2Id],
    },
  });
  assert.equal(suggested.ok, true);
  assert.equal(suggested.value.action, "suggest");
  assert.equal(suggested.value.batch.state, "suggested");
  const batchId = suggested.value.batch.id;

  const decidedBatch = await callBridge({
    stateRoot,
    method: "work/batch",
    request: {
      action: "decide",
      batchId,
      decision: "accept",
      itemIds: [item1Id],
    },
  });
  assert.equal(decidedBatch.ok, true);
  assert.equal(decidedBatch.value.batch.state, "active");

  const assigned = await callBridge({
    stateRoot,
    method: "work/batch",
    request: { action: "assign", batchId, itemIds: [item2Id] },
  });
  assert.equal(assigned.ok, true);
  assert.equal(assigned.value.items.length, 1);
  assert.equal(assigned.value.items[0].batchId, batchId);

  const batchList = await callBridge({
    stateRoot,
    method: "work/batch",
    request: { action: "list", spaceId, states: ["active"] },
  });
  assert.equal(batchList.ok, true);
  assert.equal(batchList.value.batches.length, 1);

  const batchGet = await callBridge({
    stateRoot,
    method: "work/batch",
    request: { action: "get", batchId },
  });
  assert.equal(batchGet.ok, true);
  assert.equal(batchGet.value.batch.id, batchId);

  const batchCreated = await callBridge({
    stateRoot,
    method: "work/batch",
    request: { action: "create", spaceId, title: "Direct Owner Batch" },
  });
  assert.equal(batchCreated.ok, true);
  assert.equal(batchCreated.value.batch.state, "active");

  // 7. Export (json & markdown)
  const exportedJson = await callBridge({
    stateRoot,
    method: "work/export",
    request: { spaceId, format: "json" },
  });
  assert.equal(exportedJson.ok, true);
  assert.equal(exportedJson.value.spaceId, spaceId);
  assert.equal(exportedJson.value.format, "json");
  const parsedExport = JSON.parse(exportedJson.value.content);
  assert.equal(parsedExport.space.id, spaceId);

  const exportedMd = await callBridge({
    stateRoot,
    method: "work/export",
    request: { spaceId, format: "markdown" },
  });
  assert.equal(exportedMd.ok, true);
  assert.equal(exportedMd.value.format, "markdown");
  assert.ok(exportedMd.value.content.includes("Build offline work CLI bridge v2"));

  // 8. Drop & reopen
  const dropped = await callBridge({
    stateRoot,
    method: "work/drop",
    request: { itemId: item2Id, reason: "Duplicate of main bridge item" },
  });
  assert.equal(dropped.ok, true);
  assert.equal(dropped.value.state, "dropped");

  const reopened = await callBridge({
    stateRoot,
    method: "work/reopen",
    request: { itemId: item2Id, reason: "Need follow-up after all" },
  });
  assert.equal(reopened.ok, true);
  assert.equal(reopened.value.state, "todo");

  // 9. Verify SQLite database exists at <stateRoot>/work/ledger.db in WAL mode
  const dbPath = join(stateRoot, "work", "ledger.db");
  const db = new DatabaseSync(dbPath);
  try {
    const row = db.prepare("PRAGMA journal_mode").get();
    assert.equal(String(row.journal_mode).toLowerCase(), "wal");
  } finally {
    db.close();
  }
});

test("bridge supports execution lifecycle, split, deliver, review, and artifact containment", async (t) => {
  const stateRoot = await createTempDir(t, "metis-work-bridge-exec-state-");
  const projectDir = await createTempDir(t, "metis-work-bridge-exec-proj-");
  const outsideDir = await createTempDir(t, "metis-work-bridge-outside-");

  const insideFile = join(projectDir, "notes.txt");
  const outsideFile = join(outsideDir, "secret.txt");
  await writeFile(insideFile, "artifact from inside space\n", "utf8");
  await writeFile(outsideFile, "do not read\n", "utf8");

  // Goal + split
  const goalRes = await handleBridgeRequest({
    stateRoot,
    method: "work/add",
    request: {
      cwd: projectDir,
      kind: "goal",
      title: "Phase 3 CLI Goal",
      approve: true,
    },
  });
  assert.equal(goalRes.ok, true);
  const goalId = goalRes.value.id;

  const splitRes = await handleBridgeRequest({
    stateRoot,
    method: "work/split",
    request: {
      goalId,
      tasks: [{ title: "Child task A", reviewPolicy: "human" }],
    },
  });
  assert.equal(splitRes.ok, true);
  assert.equal(splitRes.value.length, 1);
  const taskId = splitRes.value[0].id;

  // Start -> heartbeat -> plan -> handoff -> release -> start -> deliver -> review
  const started = await handleBridgeRequest({
    stateRoot,
    method: "work/start",
    request: { itemId: taskId, actor: "owner" },
  });
  assert.equal(started.ok, true);
  assert.equal(started.value.state, "in_progress");

  const beat = await handleBridgeRequest({
    stateRoot,
    method: "work/heartbeat",
    request: { itemId: taskId, actor: "owner", ttlMs: 60_000 },
  });
  assert.equal(beat.ok, true);

  const planned = await handleBridgeRequest({
    stateRoot,
    method: "work/plan",
    request: {
      itemId: taskId,
      summary: "Implement and test bridge",
      steps: [{ text: "Write bridge", done: true }],
      expectedScope: ["packages/metis-host/src/work-cli-bridge.ts"],
      estimatedSize: "small",
    },
  });
  assert.equal(planned.ok, true);
  assert.equal(planned.value.plan.summary, "Implement and test bridge");

  const handoff = await handleBridgeRequest({
    stateRoot,
    method: "work/handoff",
    request: {
      itemId: taskId,
      summary: "Halfway checkpoint",
      decisions: ["Use stdin/stdout JSON"],
      releaseLease: true,
    },
  });
  assert.equal(handoff.ok, true);
  assert.equal(handoff.value.summary, "Halfway checkpoint");

  // Re-start and deliver with an inline base64 artifact
  const restarted = await handleBridgeRequest({
    stateRoot,
    method: "work/start",
    request: { itemId: taskId },
  });
  assert.equal(restarted.ok, true);

  const delivered = await handleBridgeRequest({
    stateRoot,
    method: "work/deliver",
    request: {
      itemId: taskId,
      summary: "Delivered child task A",
      howToExperience: "Run node --test",
      artifacts: [
        {
          name: "proof.txt",
          contentBase64: Buffer.from("hello artifact", "utf8").toString("base64"),
          mimeType: "text/plain",
        },
      ],
    },
  });
  assert.equal(delivered.ok, true);
  assert.equal(delivered.value.item.state, "review");
  assert.equal(delivered.value.artifacts.length, 1);

  // Artifact put (file inside space), read, list, and containment rejection
  const putInside = await handleBridgeRequest({
    stateRoot,
    method: "work/artifact",
    request: {
      action: "put",
      itemId: taskId,
      name: "notes.txt",
      filePath: "notes.txt",
    },
  });
  assert.equal(putInside.ok, true);
  const artifactId = putInside.value.artifact.id;

  const readBack = await handleBridgeRequest({
    stateRoot,
    method: "work/artifact",
    request: { action: "read", artifactId },
  });
  assert.equal(readBack.ok, true);
  assert.equal(
    Buffer.from(readBack.value.contentBase64, "base64").toString("utf8"),
    "artifact from inside space\n",
  );

  const listArtifacts = await handleBridgeRequest({
    stateRoot,
    method: "work/artifact",
    request: { action: "list", itemId: taskId },
  });
  assert.equal(listArtifacts.ok, true);
  assert.equal(listArtifacts.value.artifacts.length, 2);

  const putOutside = await handleBridgeRequest({
    stateRoot,
    method: "work/artifact",
    request: {
      action: "put",
      itemId: taskId,
      name: "secret.txt",
      filePath: outsideFile,
    },
  });
  assert.equal(putOutside.ok, false);
  assert.equal(putOutside.error.code, "work/invalid-input");

  // Review with request_changes -> back to todo, then start/deliver/approve -> done
  const rejected = await handleBridgeRequest({
    stateRoot,
    method: "work/review",
    request: { itemId: taskId, decision: "request_changes", note: "Add one more check" },
  });
  assert.equal(rejected.ok, true);
  assert.equal(rejected.value.item.state, "todo");

  await handleBridgeRequest({ stateRoot, method: "work/start", request: { itemId: taskId } });
  await handleBridgeRequest({
    stateRoot,
    method: "work/deliver",
    request: { itemId: taskId, summary: "Addressed review" },
  });
  const approved = await handleBridgeRequest({
    stateRoot,
    method: "work/review",
    request: { itemId: taskId, decision: "approve", note: "LGTM" },
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.value.item.state, "done");

  // Approve/defer/decide/delete on an inbox item
  const tempItem = await handleBridgeRequest({
    stateRoot,
    method: "work/add",
    request: { cwd: projectDir, title: "Temporary item" },
  });
  assert.equal(tempItem.ok, true);
  const deferred = await handleBridgeRequest({
    stateRoot,
    method: "work/defer",
    request: { itemId: tempItem.value.id, reason: "Later" },
  });
  assert.equal(deferred.ok, true);
  assert.equal(deferred.value.state, "deferred");

  const deleted = await handleBridgeRequest({
    stateRoot,
    method: "work/delete",
    request: { itemId: tempItem.value.id },
  });
  assert.equal(deleted.ok, true);
  assert.equal(deleted.value.deleted, true);
  assert.equal(deleted.value.itemId, tempItem.value.id);
});

test("bridge propagates structured errors for missing item, invalid transition, unknown method, and bad JSON", async (t) => {
  const stateRoot = await createTempDir(t, "metis-work-bridge-err-");

  // Missing item -> work/not-found with itemId in details
  const missing = await callBridge({
    stateRoot,
    method: "work/show",
    request: { itemId: "W-9999" },
  });
  assert.equal(missing.ok, false);
  assert.equal(missing.error.code, "work/not-found");
  assert.equal(typeof missing.error.message, "string");
  assert.equal(missing.error.details.itemId, "W-9999");

  // Invalid transition -> work/invalid-transition
  const created = await callBridge({
    stateRoot,
    method: "work/add",
    request: { global: true, title: "Already todo", approve: true },
  });
  assert.equal(created.ok, true);
  const badTransition = await callBridge({
    stateRoot,
    method: "work/reopen",
    request: { itemId: created.value.id, reason: "Cannot reopen todo" },
  });
  assert.equal(badTransition.ok, false);
  assert.equal(badTransition.error.code, "work/invalid-transition");
  assert.equal(badTransition.error.details.itemId, created.value.id);
  assert.equal(badTransition.error.details.state, "todo");

  // Unknown method -> work/invalid-input
  const unknown = await callBridge({
    stateRoot,
    method: "work/does-not-exist",
    request: {},
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, "work/invalid-input");
  assert.equal(unknown.error.details.method, "work/does-not-exist");

  // Bad JSON on stdin -> structured work/invalid-input error
  const badJsonRaw = await runBridgeRaw("{ not valid json");
  assert.equal(badJsonRaw.code, 0);
  const badJson = JSON.parse(badJsonRaw.stdout.trim());
  assert.equal(badJson.ok, false);
  assert.equal(badJson.error.code, "work/invalid-input");
  assert.match(badJson.error.message, /Invalid JSON/i);
});

test("bridge stays zero-dsh and runs cleanly via symlinked entrypoint path", async (t) => {
  const compiledSource = await readFile(bridgeScriptPath, "utf8");
  assert.equal(
    compiledSource.includes("@deepseek-ai/"),
    false,
    "compiled bridge must not reference @deepseek-ai/ packages",
  );
  assert.equal(
    compiledSource.includes("cordis"),
    false,
    "compiled bridge must not reference cordis",
  );

  // Verify symlinked entrypoint path triggers main CLI execution
  const stateRoot = await createTempDir(t, "metis-work-bridge-sym-state-");
  const linkDir = await createTempDir(t, "metis-work-bridge-sym-bin-");
  const linkPath = join(linkDir, "bridge-link.mjs");
  await mkdir(linkDir, { recursive: true });
  await symlink(bridgeScriptPath, linkPath);

  const startedAt = performance.now();
  const res = await callBridge(
    { stateRoot, method: "work/status", request: { global: true } },
    linkPath,
  );
  const elapsedMs = performance.now() - startedAt;
  assert.equal(res.ok, true);
  assert.equal(res.value.space.id, "global");
  assert.ok(
    elapsedMs < 5000,
    `expected fast zero-dsh cold start, took ${Math.round(elapsedMs)}ms`,
  );
});
