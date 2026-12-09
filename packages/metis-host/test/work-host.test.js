import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  boot,
  createRuntimeResolution,
  loadProfileDirectory,
  PluginPackages,
  readProfilePatches,
  reportSkippedBundles,
} from "@deepseek-ai/dsh-app-boot";
import { RemoteError } from "@deepseek-ai/dsh-typert-protocol";

import { AGENT_WORK_TOOL_NAMES, WORK_AGENT_CONTRACT, WORK_CONTRACT_SECTION_NAME } from "../lib/index.js";

const BUILTIN_BUNDLE_NAME = "@metis/host-builtin";
const PROFILE_ROOT_FILENAME = "cordis.yml";
const PROFILE_ROOT_CONFIG = "[]\n";
const pluginEntryPath = fileURLToPath(
  new URL("../lib/index.js", import.meta.url),
);
const installAnchor = fileURLToPath(
  new URL("../package.json", import.meta.url),
);

let nextRpcId = 0;

const testCleanups = new WeakMap();

// node:test runs t.after hooks in FIFO order; run per-test cleanups in LIFO
// order so mux sockets close before Host dispose and Host stops before temp dirs are removed.
function registerCleanup(t, fn) {
  let stack = testCleanups.get(t);
  if (!stack) {
    stack = [];
    testCleanups.set(t, stack);
    t.after(async () => {
      const errors = [];
      while (stack.length > 0) {
        const cleanup = stack.pop();
        try {
          await cleanup();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(
          errors,
          "multiple test cleanups failed",
        );
      }
    });
  }
  stack.push(fn);
}

/**
 * Boot a real in-process Metis Host profile mirroring `src/host.ts`, so tests
 * can exercise both HTTP/WebSocket owner RPCs and live Cordis services
 * (`tools`, `systemPrompt`, `metisWork`, `agent/pre-step`, `session/event`)
 * in the same process without installing global SIGTERM/exit handlers.
 */
async function startHost(t) {
  const stateRoot = await mkdtemp(join(tmpdir(), "metis-work-host-"));
  registerCleanup(t, () => rm(stateRoot, { recursive: true, force: true }));
  const home = join(stateRoot, "host");
  await mkdir(home, { recursive: true });
  const canonicalHome = await realpath(home);
  const canonicalStateRoot = await realpath(stateRoot);
  const profileDir = join(canonicalHome, "host-profile");

  await mkdir(profileDir, { recursive: true });
  await mkdir(join(canonicalStateRoot, "sessions"), { recursive: true });
  await mkdir(join(canonicalHome, "storages"), { recursive: true });
  await mkdir(join(canonicalHome, "cache"), { recursive: true });

  await writeFile(
    join(profileDir, "package.json"),
    `${
      JSON.stringify(
        {
          name: "metis-private-host-test",
          private: true,
          dsh: {
            profile: {
              bundles: ["@deepseek-ai/dsh-base", BUILTIN_BUNDLE_NAME],
            },
          },
        },
        null,
        2,
      )
    }\n`,
  );

  const bundleDir = join(
    profileDir,
    "node_modules",
    "@metis",
    "host-builtin",
  );
  await mkdir(bundleDir, { recursive: true });
  await writeFile(
    join(bundleDir, "package.json"),
    `${
      JSON.stringify(
        {
          name: BUILTIN_BUNDLE_NAME,
          version: "0.0.0",
          private: true,
          dsh: { bundle: { patch: "./cordis.patch.yml" } },
        },
        null,
        2,
      )
    }\n`,
  );
  await writeFile(
    join(bundleDir, "cordis.patch.yml"),
    `${
      JSON.stringify(
        [
          {
            id: "credentials",
            config: {
              path: join(canonicalStateRoot, "credentials.yaml"),
            },
          },
          {
            id: "session-persistence-jsonl",
            config: { root: join(canonicalStateRoot, "sessions") },
          },
          {
            id: "storage-json",
            config: { root: join(canonicalHome, "storages") },
          },
          {
            id: "session-query-sqlite",
            config: {
              path: join(
                canonicalHome,
                "cache",
                "session-search.sqlite",
              ),
              openAt: "first-search",
            },
          },
          { id: "deepseek-account", disabled: true },
          { id: "llm-deepseek-account", disabled: true },
          { id: "plugin-manager", disabled: true },
          { id: "tool-plugin-manager", disabled: true },
          { id: "hmr", disabled: true },
          {
            insert: [
              {
                id: "webserver",
                name: "@deepseek-ai/dsh-host-webserver",
                config: { host: "127.0.0.1", port: 0 },
              },
              {
                id: "connection",
                name: "@deepseek-ai/dsh-client-connection",
                inject: ["webServer"],
              },
              { id: "workspace", name: "@deepseek-ai/dsh-workspace" },
              {
                id: "file-references",
                name: "@deepseek-ai/dsh-file-reference-local",
              },
              {
                id: "file-uploads",
                name: "@deepseek-ai/dsh-client-file-upload",
              },
              {
                id: "session-stats",
                name: "@deepseek-ai/dsh-session-stats",
              },
              {
                id: "session-controller",
                name: "@deepseek-ai/dsh-api-session-controller",
              },
              {
                id: "settings-controller",
                name: "@deepseek-ai/dsh-api-settings-controller",
              },
              {
                id: "workspace-controller",
                name: "@deepseek-ai/dsh-api-workspace-controller",
              },
              {
                id: "api-remotes",
                name: "@deepseek-ai/dsh-api-remotes",
              },
              {
                id: "api-job-controller",
                name: "@deepseek-ai/dsh-api-job-controller",
              },
              {
                id: "tool-ask-user",
                name: "@deepseek-ai/dsh-tool-ask-user",
                config: { mode: "legacy" },
              },
              {
                id: "metis-host",
                name: pluginEntryPath,
                config: { stateRoot: canonicalStateRoot },
              },
            ],
          },
        ],
        null,
        2,
      )
    }\n`,
  );
  await writeFile(join(profileDir, "cordis.patch.yml"), "[]\n");
  await writeFile(
    join(profileDir, PROFILE_ROOT_FILENAME),
    PROFILE_ROOT_CONFIG,
  );

  const prevDshHome = process.env.DSH_HOME;
  process.env.DSH_HOME = canonicalHome;
  registerCleanup(t, () => {
    if (prevDshHome === undefined) {
      delete process.env.DSH_HOME;
    } else {
      process.env.DSH_HOME = prevDshHome;
    }
  });

  const profile = loadProfileDirectory("dsh", profileDir, installAnchor);
  reportSkippedBundles("dsh", profile);
  assert.equal(
    profile.skippedBundles.length,
    0,
    `skipped bundles: ${JSON.stringify(profile.skippedBundles)}`,
  );

  const resolution = await createRuntimeResolution({
    installAnchor,
    profile,
  });

  const profileContext = {
    name: "metis-work-test",
    dir: profile.dir,
    patchPath: profile.patchPath,
    installAnchor,
    startedBundles: profile.layers.map((layer) => layer.packageName),
    cwd: process.cwd(),
    home: canonicalHome,
    overlays: [],
    telemetryDisabledEnv: "1",
  };
  const patches = readProfilePatches("dsh", profileContext, profile);
  const rootConfig = join(profile.dir, PROFILE_ROOT_FILENAME);

  const ctx = await boot("dsh", rootConfig, patches, async (hostCtx) => {
    hostCtx.provide("profileContext", profileContext);
    await hostCtx.plugin(PluginPackages, { resolution });
  });

  registerCleanup(t, async () => {
    await ctx.fiber.dispose();
  });

  const webUrl = new URL("/", ctx.webServer.getOrigin()).href;
  const connectUrl = new URL("/connect", webUrl);
  const authUrl = ctx.connection.authenticatedUrl(connectUrl.href);
  const cookie = await authenticate(authUrl);

  return {
    ctx,
    webUrl,
    authUrl,
    cookie,
    stateRoot: canonicalStateRoot,
    home: canonicalHome,
  };
}

async function authenticate(authUrl) {
  const connect = await fetch(authUrl, {
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(connect.status, 302);
  const setCookie = connect.headers.get("set-cookie");
  assert.ok(setCookie, "connect must issue a session cookie");
  return setCookie.split(";", 1)[0];
}

async function postRpc(webUrl, cookie, method, request) {
  const rpcId = `metis-work-host-test:${method}:${nextRpcId++}`;
  const response = await fetch(new URL(`/api/${method}`, webUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie,
    },
    body: JSON.stringify({
      type: "client-request",
      rpcId,
      method,
      payload: { args: { request } },
    }),
    signal: AbortSignal.timeout(15_000),
  });
  assert.equal(response.status, 200);
  const envelope = await response.json();
  assert.equal(envelope.type, "server-response");
  assert.equal(envelope.rpcId, rpcId);
  return envelope;
}

async function openRemoteMuxConnection(webUrl, cookie) {
  const socket = await new Promise((resolve, reject) => {
    const request = httpRequest(new URL("/api/remote.mux", webUrl), {
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": Buffer.alloc(16, 11).toString("base64"),
        "sec-websocket-version": "13",
        cookie,
      },
      signal: AbortSignal.timeout(10_000),
    });
    request.once("response", (response) => {
      response.resume();
      reject(
        new Error(`unexpected WS HTTP status ${response.statusCode}`),
      );
    });
    request.once("upgrade", (_response, upgradedSocket, head) => {
      resolve({ socket: upgradedSocket, head });
    });
    request.once("error", reject);
    request.end();
  });

  const sendFrame = (opcode, payloadBuf) => {
    const mask = Buffer.from([3, 4, 5, 6]);
    const len = payloadBuf.length;
    let header;
    if (len < 126) {
      header = Buffer.from([0x80 | opcode, 0x80 | len]);
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      throw new Error("test frame payload too large");
    }
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i += 1) {
      masked[i] = payloadBuf[i] ^ mask[i & 3];
    }
    socket.socket.write(Buffer.concat([header, mask, masked]));
  };

  let buffer = socket.head && socket.head.length > 0
    ? Buffer.from(socket.head)
    : Buffer.alloc(0);
  const queue = [];
  const waiters = [];
  let closed = false;
  let socketError = null;
  const push = (item) => {
    if (waiters.length > 0) {
      waiters.shift().resolve(item);
    } else {
      queue.push(item);
    }
  };
  const closeQueue = (error = null) => {
    if (closed) return;
    closed = true;
    const expectedCloseError = error
      && (error.code === "ECONNRESET"
        || error.code === "EPIPE"
        || error.code === "ECONNABORTED");
    if (error && !expectedCloseError) {
      socketError = error;
    }
    while (waiters.length > 0) {
      const waiter = waiters.shift();
      if (socketError) {
        waiter.reject(socketError);
      } else {
        waiter.resolve(null);
      }
    }
  };
  const drain = () => {
    while (buffer.length >= 2) {
      const opcode = buffer[0] & 0x0f;
      const masked = (buffer[1] & 0x80) !== 0;
      let length = buffer[1] & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (buffer.length < 4) return;
        length = buffer.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (buffer.length < 10) return;
        length = Number(buffer.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buffer.length < offset + maskLen + length) return;
      const payload = buffer.subarray(
        offset + maskLen,
        offset + maskLen + length,
      );
      buffer = buffer.subarray(offset + maskLen + length);
      if (opcode === 0x9) {
        sendFrame(0xa, payload);
      } else if (opcode === 0x1) {
        push(JSON.parse(payload.toString("utf8")));
      } else if (opcode === 0x8) {
        push(null);
      }
    }
  };
  socket.socket.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    drain();
  });
  socket.socket.on("error", (error) => {
    closeQueue(error);
  });
  socket.socket.on("close", () => {
    closeQueue();
  });
  drain();

  const nextFrame = (timeoutMs = 10_000) =>
    new Promise((resolve, reject) => {
      if (queue.length > 0) {
        resolve(queue.shift());
        return;
      }
      if (closed) {
        if (socketError) {
          reject(socketError);
        } else {
          resolve(null);
        }
        return;
      }
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(waiter);
        if (idx >= 0) waiters.splice(idx, 1);
        reject(new Error("timed out waiting for remote.mux frame"));
      }, timeoutMs);
      const waiter = {
        resolve: (item) => {
          clearTimeout(timer);
          resolve(item);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
      waiters.push(waiter);
    });

  return {
    openStream: (streamId, endpoint, args) => {
      sendFrame(
        0x1,
        Buffer.from(
          JSON.stringify({
            type: "open",
            streamId,
            endpoint,
            payload: { args },
          }),
          "utf8",
        ),
      );
    },
    cancelStream: (streamId) => {
      sendFrame(
        0x1,
        Buffer.from(
          JSON.stringify({ type: "cancel", streamId }),
          "utf8",
        ),
      );
    },
    nextFrame,
    close: () => {
      closeQueue();
      try {
        socket.socket.destroy();
      } catch {
        // ignore
      }
    },
  };
}

/**
 * Derive a Cordis-scoped `WorkService` receiver carrying a simulated
 * non-owner `ctx.invocation.peer.principal`, mirroring how `TypertGateway`
 * binds `receiverContext.extend({ invocation }).get("metisWork")`.
 */
function workServiceWithPrincipal(ctx, principal) {
  const invocation = {
    peer: { principal },
  };
  return ctx.extend({ invocation }).get("metisWork");
}

function assertOwnerRequired(fn, label) {
  let caught;
  try {
    const result = fn();
    if (result && typeof result.then === "function") {
      return result.then(
        () => {
          assert.fail(`expected work/owner-required for ${label}`);
        },
        (error) => {
          assert.ok(
            error instanceof RemoteError,
            `${label}: expected RemoteError, got ${String(error)}`,
          );
          assert.equal(error.code, "work/owner-required", label);
        },
      );
    }
  } catch (error) {
    caught = error;
  }
  assert.ok(
    caught instanceof RemoteError,
    `${label}: expected RemoteError, got ${String(caught)}`,
  );
  assert.equal(caught.code, "work/owner-required", label);
  return undefined;
}

// =============================================================================
// 1. Owner principal isolation (negative + positive tests)
// =============================================================================

test(
  "WorkService enforces work/owner-required on owner-only RPCs while allowing non-owner execution RPCs",
  { timeout: 60_000 },
  async (t) => {
    const projectDir = await mkdtemp(
      join(tmpdir(), "metis-work-owner-proj-"),
    );
    registerCleanup(t, () => rm(projectDir, { recursive: true, force: true }));

    const running = await startHost(t);
    const { ctx, webUrl, cookie } = running;

    // Owner over HTTP cookie resolves space and seeds items for negative/positive checks.
    const spaceRes = await postRpc(webUrl, cookie, "work/space", {
      action: "resolve",
      cwd: projectDir,
    });
    assert.equal(spaceRes.result.ok, true, JSON.stringify(spaceRes.result));
    const spaceId = spaceRes.result.value.space.id;

    // Owner over HTTP succeeds on direct approve add, approve, defer, drop, reopen, review, batch create/decide/assign, delete.
    const ownerDirectTodo = await postRpc(webUrl, cookie, "work/add", {
      spaceId,
      title: "Owner direct todo",
      approve: true,
      reviewPolicy: "human",
    });
    assert.equal(ownerDirectTodo.result.ok, true);
    assert.equal(ownerDirectTodo.result.value.state, "todo");

    const ownerGoal = await postRpc(webUrl, cookie, "work/add", {
      spaceId,
      kind: "goal",
      title: "Owner approved goal",
      initialState: "todo",
    });
    assert.equal(ownerGoal.result.ok, true);
    assert.equal(ownerGoal.result.value.state, "todo");
    const goalId = ownerGoal.result.value.id;

    const ownerInboxRes = await postRpc(webUrl, cookie, "work/add", {
      spaceId,
      title: "Inbox item for triage tests",
    });
    assert.equal(ownerInboxRes.result.ok, true);
    const inboxItemId = ownerInboxRes.result.value.id;

    const ownerDoneRes = await postRpc(webUrl, cookie, "work/add", {
      spaceId,
      title: "Deliverable item for review/reopen",
      approve: true,
      reviewPolicy: "human",
    });
    assert.equal(ownerDoneRes.result.ok, true);
    const reviewItemId = ownerDoneRes.result.value.id;

    const ownerStartReview = await postRpc(webUrl, cookie, "work/start", {
      itemId: reviewItemId,
      actor: "owner",
    });
    assert.equal(ownerStartReview.result.ok, true);
    const ownerDeliverReview = await postRpc(
      webUrl,
      cookie,
      "work/deliver",
      {
        itemId: reviewItemId,
        summary: "Ready for owner review",
        howToExperience: "Inspect output",
      },
    );
    assert.equal(ownerDeliverReview.result.ok, true);
    assert.equal(ownerDeliverReview.result.value.item.state, "review");

    // Non-owner simulated Cordis invocation (`principal = { kind: "agent" }`).
    const agentWork = workServiceWithPrincipal(ctx, { kind: "agent" });

    // Non-owner ALLOWED: space, status, list, show, search
    const agentSpace = await agentWork.space({
      action: "resolve",
      spaceId,
    });
    assert.equal(agentSpace.action, "resolve");
    assert.equal(agentSpace.space.id, spaceId);

    const agentStatus = await agentWork.status({ spaceId });
    assert.equal(agentStatus.space.id, spaceId);
    assert.ok(agentStatus.counts.inbox >= 1);

    const agentListed = await agentWork.list({ spaceId });
    assert.ok(agentListed.length >= 3);

    const agentShown = agentWork.show({ itemId: inboxItemId });
    assert.equal(agentShown.item.id, inboxItemId);

    const agentSearched = await agentWork.search({
      spaceId,
      query: "triage",
    });
    assert.ok(agentSearched.some((hit) => hit.item.id === inboxItemId));

    // Non-owner ALLOWED: add into inbox
    const agentAdded = await agentWork.add({
      spaceId,
      title: "Agent proposed task",
      why: "Needs owner approval",
      reviewPolicy: "auto",
    });
    assert.equal(agentAdded.state, "inbox");

    // Non-owner ALLOWED: split an approved goal
    const splitTasks = agentWork.split({
      goalId,
      tasks: [
        { title: "Child task A", reviewPolicy: "auto" },
        { title: "Child task B", reviewPolicy: "auto" },
      ],
    });
    assert.equal(splitTasks.length, 2);
    assert.equal(splitTasks[0].state, "todo");
    assert.equal(splitTasks[1].state, "todo");
    const taskAId = splitTasks[0].id;
    const taskBId = splitTasks[1].id;

    // Non-owner ALLOWED: start (normal), heartbeat, plan, handoff, deliver
    const startedA = agentWork.start({
      itemId: taskAId,
      actor: "agent:session-iso",
      sessionId: "session-iso",
    });
    assert.equal(startedA.state, "in_progress");
    assert.equal(startedA.lease?.sessionId, "session-iso");

    const hbA = agentWork.heartbeat({
      itemId: taskAId,
      actor: "agent:session-iso",
      sessionId: "session-iso",
    });
    assert.equal(hbA.state, "in_progress");

    const plannedA = agentWork.plan({
      itemId: taskAId,
      summary: "Execute child task A",
      steps: [{ text: "Implement", done: false }],
      expectedScope: ["src/a.ts"],
      updatedBy: "agent:session-iso",
    });
    assert.equal(plannedA.plan?.summary, "Execute child task A");

    const handoffA = agentWork.handoff({
      itemId: taskAId,
      actor: "agent:session-iso",
      sessionId: "session-iso",
      summary: "Progress checkpoint on A",
      nextStep: "Deliver A",
    });
    assert.equal(handoffA.kind, "handoff");

    const deliveredA = await agentWork.deliver(
      {
        itemId: taskAId,
        actor: "agent:session-iso",
        sessionId: "session-iso",
        summary: "Completed A",
        howToExperience: "Check result A",
      },
      new AbortController().signal,
    );
    assert.equal(deliveredA.item.state, "done");

    // Non-owner ALLOWED: batch suggest, list, get
    const suggestedBatchRes = await agentWork.batch({
      action: "suggest",
      spaceId,
      title: "Agent suggested batch",
      rationale: "Related items",
      sharedApproach: "Fix together",
      itemIds: [taskBId],
    });
    assert.equal(suggestedBatchRes.action, "suggest");
    assert.equal(suggestedBatchRes.batch.state, "suggested");
    const suggestedBatchId = suggestedBatchRes.batch.id;

    const listedBatches = await agentWork.batch({
      action: "list",
      spaceId,
    });
    assert.equal(listedBatches.action, "list");
    assert.ok(listedBatches.batches.some((b) => b.id === suggestedBatchId));

    const gotBatch = await agentWork.batch({
      action: "get",
      batchId: suggestedBatchId,
    });
    assert.equal(gotBatch.action, "get");
    assert.equal(gotBatch.batch?.id, suggestedBatchId);

    // Start taskB under owner so force-start / force-release checks have an active foreign lease.
    const startedB = await postRpc(webUrl, cookie, "work/start", {
      itemId: taskBId,
      actor: "owner",
    });
    assert.equal(startedB.result.ok, true);

    // Non-owner REJECTED with work/owner-required on every owner-only operation:
    assertOwnerRequired(
      () =>
        agentWork.edit({
          itemId: inboxItemId,
          title: "Agent edit attempt",
        }),
      "work/edit",
    );
    await assertOwnerRequired(
      () =>
        agentWork.artifact({
          action: "put",
          itemId: inboxItemId,
          name: "agent-upload.txt",
          contentText: "blocked",
        }),
      "work/artifact(put)",
    );
    assertOwnerRequired(
      () => agentWork.approve({ itemId: inboxItemId }),
      "work/approve",
    );
    assertOwnerRequired(
      () => agentWork.defer({ itemId: inboxItemId, reason: "later" }),
      "work/defer",
    );
    assertOwnerRequired(
      () => agentWork.drop({ itemId: inboxItemId, reason: "nope" }),
      "work/drop",
    );
    assertOwnerRequired(
      () => agentWork.delete({ itemId: inboxItemId }),
      "work/delete",
    );
    assertOwnerRequired(
      () => agentWork.reopen({ itemId: taskAId, reason: "reopen attempt" }),
      "work/reopen",
    );
    assertOwnerRequired(
      () =>
        agentWork.review({
          itemId: reviewItemId,
          decision: "approve",
          note: "self-approve attempt",
        }),
      "work/review",
    );
    await assertOwnerRequired(
      () =>
        agentWork.add({
          spaceId,
          title: "Sneaky approve:true",
          approve: true,
        }),
      "work/add(approve:true)",
    );
    await assertOwnerRequired(
      () =>
        agentWork.add({
          spaceId,
          title: "Sneaky initialState:todo",
          initialState: "todo",
        }),
      "work/add(initialState:todo)",
    );
    assertOwnerRequired(
      () =>
        agentWork.start({
          itemId: taskBId,
          actor: "agent:hijack",
          force: true,
        }),
      "work/start(force:true)",
    );
    assertOwnerRequired(
      () =>
        agentWork.release({
          itemId: taskBId,
          actor: "agent:hijack",
          force: true,
        }),
      "work/release(force:true)",
    );
    await assertOwnerRequired(
      () =>
        agentWork.batch({
          action: "create",
          spaceId,
          title: "Direct active batch attempt",
        }),
      "work/batch(create)",
    );
    await assertOwnerRequired(
      () =>
        agentWork.batch({
          action: "decide",
          batchId: suggestedBatchId,
          decision: "accept",
        }),
      "work/batch(decide)",
    );
    await assertOwnerRequired(
      () =>
        agentWork.batch({
          action: "assign",
          batchId: suggestedBatchId,
          itemIds: [taskBId],
        }),
      "work/batch(assign)",
    );

    // Non-owner cannot release a foreign active lease by omitting actor on work/release
    // or by passing releaseLease: true on work/handoff.
    assert.throws(
      () => agentWork.release({ itemId: taskBId }),
      (error) => error instanceof RemoteError && error.code === "work/leased",
    );
    assert.throws(
      () =>
        agentWork.handoff({
          itemId: taskBId,
          summary: "Attempt to release owner lease via handoff",
          releaseLease: true,
        }),
      (error) => error instanceof RemoteError && error.code === "work/leased",
    );
    const taskBStillLeased = await postRpc(webUrl, cookie, "work/show", {
      itemId: taskBId,
    });
    assert.equal(taskBStillLeased.result.ok, true);
    assert.equal(taskBStillLeased.result.value.item.state, "in_progress");
    assert.equal(taskBStillLeased.result.value.item.lease?.actor, "owner");

    // Owner over HTTP succeeds on those same owner-only RPCs.
    const ownerApprove = await postRpc(webUrl, cookie, "work/approve", {
      itemId: inboxItemId,
    });
    assert.equal(ownerApprove.result.ok, true);
    assert.equal(ownerApprove.result.value.state, "todo");

    const ownerReview = await postRpc(webUrl, cookie, "work/review", {
      itemId: reviewItemId,
      decision: "approve",
      note: "Looks good",
    });
    assert.equal(ownerReview.result.ok, true);
    assert.equal(ownerReview.result.value.item.state, "done");

    const ownerReopen = await postRpc(webUrl, cookie, "work/reopen", {
      itemId: reviewItemId,
      reason: "Found edge case",
    });
    assert.equal(ownerReopen.result.ok, true);
    assert.equal(ownerReopen.result.value.state, "todo");

    const ownerDecideBatch = await postRpc(webUrl, cookie, "work/batch", {
      action: "decide",
      batchId: suggestedBatchId,
      decision: "accept",
    });
    assert.equal(ownerDecideBatch.result.ok, true);
    assert.equal(ownerDecideBatch.result.value.batch.state, "active");

    const ownerForceRelease = await postRpc(
      webUrl,
      cookie,
      "work/release",
      {
        itemId: taskBId,
        force: true,
      },
    );
    assert.equal(ownerForceRelease.result.ok, true);
    assert.equal(ownerForceRelease.result.value.state, "todo");
  },
);

// =============================================================================
// 2. Agent tool surface, trust boundary & live work/follow streaming
// =============================================================================

test(
  "WorkPlugin registers exact 9 agent work tools, blocks owner-only tools, executes full lifecycle, and emits work/follow events",
  { timeout: 60_000 },
  async (t) => {
    const projectDir = await mkdtemp(
      join(tmpdir(), "metis-work-tools-proj-"),
    );
    registerCleanup(t, () => rm(projectDir, { recursive: true, force: true }));

    const running = await startHost(t);
    const { ctx, webUrl, cookie } = running;

    const tools = ctx.get("tools");
    assert.ok(tools, "tools service must be active on booted Host");

    const registeredWorkTools = tools
      .definitions()
      .map((def) => def.name)
      .filter((name) => name.startsWith("work_"))
      .sort();

    assert.deepEqual(
      registeredWorkTools,
      [...AGENT_WORK_TOOL_NAMES].sort(),
      "Host must register the exact 9 AGENT_WORK_TOOL_NAMES",
    );

    const forbiddenTools = [
      "work_approve",
      "work_drop",
      "work_delete",
      "work_decide",
      "work_review",
      "work_reopen",
      "work_close",
      "work_verify",
    ];
    for (const forbidden of forbiddenTools) {
      assert.equal(
        tools.get(forbidden),
        undefined,
        `owner-only tool ${forbidden} must never be registered`,
      );
    }

    // Resolve space so we can subscribe to live work/follow before tool mutations.
    const spaceRes = await postRpc(webUrl, cookie, "work/space", {
      action: "resolve",
      cwd: projectDir,
    });
    assert.equal(spaceRes.result.ok, true);
    const spaceId = spaceRes.result.value.space.id;

    const mux = await openRemoteMuxConnection(webUrl, cookie);
    registerCleanup(t, () => mux.close());
    mux.openStream("work-tools-follow", "work/follow", {
      request: { spaceId, afterSeq: 0 },
    });

    const receivedEvents = [];
    const waitForEvent = async (predicate, label) => {
      const existing = receivedEvents.find(predicate);
      if (existing) return existing;
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const frame = await mux.nextFrame(
          Math.max(100, deadline - Date.now()),
        );
        if (frame === null) {
          throw new Error(
            `remote.mux closed before expected frame arrived (work/follow ${label})`,
          );
        }
        if (
          frame.type === "item"
          && frame.streamId === "work-tools-follow"
        ) {
          receivedEvents.push(frame.value);
          if (predicate(frame.value)) return frame.value;
        }
      }
      assert.fail(
        `timed out waiting for work/follow event (${label}); received=${JSON.stringify(receivedEvents)}`,
      );
    };

    await waitForEvent(
      (ev) => ev.type === "space.created" && ev.spaceId === spaceId,
      "space.created replay",
    );

    const sessionId = "session-agent-e2e";
    const execCtx = {
      agent: {
        id: sessionId,
        session: {
          id: sessionId,
          header: { cwd: projectDir },
        },
      },
      signal: new AbortController().signal,
    };
    const runTool = async (name, args) => {
      const def = tools.get(name);
      assert.ok(def, `tool ${name} must be registered`);
      return await def.execute(args, execCtx);
    };

    // 1) work_propose -> enters inbox
    const proposedGoal = await runTool("work_propose", {
      kind: "goal",
      title: "Ship telemetry exporter",
      why: "Improve observability across Host sessions",
      goal: "Export structured metrics cleanly",
      tags: ["telemetry"],
    });
    assert.equal(proposedGoal.space.id, spaceId);
    assert.equal(proposedGoal.item.state, "inbox");
    assert.equal(proposedGoal.item.kind, "goal");
    const goalId = proposedGoal.item.id;

    await waitForEvent(
      (ev) => ev.type === "item.created" && ev.itemId === goalId,
      "work_propose item.created",
    );

    // 2) Owner approves goal via HTTP RPC
    const approvedGoal = await postRpc(webUrl, cookie, "work/approve", {
      itemId: goalId,
    });
    assert.equal(approvedGoal.result.ok, true);
    assert.equal(approvedGoal.result.value.state, "todo");

    await waitForEvent(
      (ev) => ev.type === "item.decided" && ev.itemId === goalId,
      "owner approve item.decided",
    );

    // 3) work_split -> in-scope child inherits todo, outOfScope enters inbox
    const splitRes = await runTool("work_split", {
      goalId,
      tasks: [
        {
          title: "Implement metrics collector",
          reviewPolicy: "auto",
          tags: ["telemetry", "collector"],
        },
        {
          title: "Explore Prometheus remote-write",
          outOfScope: true,
          reviewPolicy: "human",
        },
      ],
    });
    assert.equal(splitRes.goalId, goalId);
    assert.equal(splitRes.tasks.length, 2);
    const inScopeTask = splitRes.tasks[0];
    const outOfScopeTask = splitRes.tasks[1];
    assert.equal(inScopeTask.state, "todo");
    assert.equal(outOfScopeTask.state, "inbox");

    await waitForEvent(
      (ev) => ev.type === "goal.split" && ev.itemId === goalId,
      "work_split goal.split",
    );

    // Verify work_list sees active space counts
    const listed = await runTool("work_list", { spaceId });
    assert.equal(listed.counts.readyTodo >= 1, true);
    assert.equal(listed.counts.inbox, 1);

    // 4) work_start with dynamic plan
    const started = await runTool("work_start", {
      itemId: inScopeTask.id,
      plan: {
        summary: "Add collector module and unit tests",
        scope: ["src/metrics.ts", "test/metrics.test.js"],
        estimatedScale: "small",
        steps: [
          { text: "Implement collector", done: false },
          { text: "Verify artifact output", done: false },
        ],
      },
    });
    assert.equal(started.item.state, "in_progress");
    assert.equal(started.item.lease?.sessionId, sessionId);
    assert.equal(
      started.item.plan?.summary,
      "Add collector module and unit tests",
    );
    assert.equal(started.item.plan?.steps.length, 2);

    await waitForEvent(
      (ev) => ev.type === "item.started" && ev.itemId === inScopeTask.id,
      "work_start item.started",
    );
    await waitForEvent(
      (ev) => ev.type === "item.plan_updated" && ev.itemId === inScopeTask.id,
      "work_start item.plan_updated",
    );

    // 5) work_handoff
    const handoffRes = await runTool("work_handoff", {
      itemId: inScopeTask.id,
      summary: "Collector implemented; preparing delivery artifact",
      decisions: ["Use ring buffer for recent samples"],
      pitfalls: ["Avoid synchronous disk flush"],
      nextStep: "Deliver with sample metrics report",
      changedPaths: ["src/metrics.ts"],
      plan: {
        steps: [
          { text: "Implement collector", done: true },
          { text: "Verify artifact output", done: false },
        ],
      },
    });
    assert.equal(handoffRes.handoff.kind, "handoff");
    assert.equal(handoffRes.item.plan?.steps[0].done, true);

    await waitForEvent(
      (ev) => ev.type === "item.handoff" && ev.itemId === inScopeTask.id,
      "work_handoff item.handoff",
    );

    // 6) work_deliver with howToExperience + artifact -> auto-completes to done
    const delivered = await runTool("work_deliver", {
      itemId: inScopeTask.id,
      summary: "Implemented telemetry collector with ring buffer",
      howToExperience: "Run the metrics smoke command and inspect report.txt",
      artifacts: [
        {
          name: "report.txt",
          content: "metrics_total=42\n",
          mimeType: "text/plain",
        },
      ],
    });
    assert.equal(delivered.item.state, "done");
    assert.equal(delivered.delivery.status, "accepted");
    assert.equal(
      delivered.delivery.howToExperience,
      "Run the metrics smoke command and inspect report.txt",
    );
    assert.equal(delivered.artifacts.length, 1);
    assert.equal(delivered.artifacts[0].name, "report.txt");

    await waitForEvent(
      (ev) => ev.type === "delivery.started" && ev.itemId === inScopeTask.id,
      "work_deliver delivery.started",
    );

    // 7) work_search & work_get find the delivered item and its artifacts
    const searchRes = await runTool("work_search", {
      query: "ring buffer",
      spaceId,
    });
    assert.ok(
      searchRes.hits.some((hit) => hit.item.id === inScopeTask.id),
      `expected delivered item in search hits: ${JSON.stringify(searchRes.hits)}`,
    );

    const detail = await runTool("work_get", { itemId: inScopeTask.id });
    assert.equal(detail.item.id, inScopeTask.id);
    assert.equal(detail.item.state, "done");
    assert.equal(detail.deliveries.length, 1);
    assert.equal(detail.artifacts.length, 1);
    assert.equal(detail.handoffs.length, 1);

    // 8) work_batch_suggest creates a suggested batch only
    const batchRes = await runTool("work_batch_suggest", {
      spaceId,
      title: "Telemetry follow-ups",
      rationale: "Group deferred telemetry extensions",
      sharedApproach: "Reuse exporter config schema",
      itemIds: [outOfScopeTask.id],
    });
    assert.equal(batchRes.batch.state, "suggested");
    assert.deepEqual(batchRes.batch.suggestedItemIds, [outOfScopeTask.id]);

    await waitForEvent(
      (ev) =>
        ev.type === "batch.suggested"
        && ev.batchId === batchRes.batch.id,
      "work_batch_suggest batch.suggested",
    );

    mux.cancelStream("work-tools-follow");
    mux.close();
  },
);

// =============================================================================
// 3. Static contract & `agent/pre-step` dynamic context injection
// =============================================================================

test(
  "WorkPlugin registers static metis-work-contract and injects deduplicated active-item context on agent/pre-step",
  { timeout: 60_000 },
  async (t) => {
    const projectDir = await mkdtemp(join(tmpdir(), "metis-work-prestep-"));
    registerCleanup(t, () => rm(projectDir, { recursive: true, force: true }));

    const running = await startHost(t);
    const { ctx, webUrl, cookie } = running;

    const systemPrompt = ctx.get("systemPrompt");
    assert.ok(systemPrompt, "systemPrompt service must be active");
    const assembly = await systemPrompt.assemble();
    const contractSection = assembly.sections.find(
      (section) => section.name === WORK_CONTRACT_SECTION_NAME,
    );
    assert.ok(
      contractSection,
      `expected ${WORK_CONTRACT_SECTION_NAME} in assembled systemPrompt sections`,
    );
    assert.equal(contractSection.text, WORK_AGENT_CONTRACT);
    assert.match(contractSection.text, /work_propose/u);
    assert.match(contractSection.text, /work_deliver/u);
    assert.match(contractSection.text, /howToExperience/u);

    const opened = await postRpc(webUrl, cookie, "project/open", {
      path: projectDir,
    });
    assert.equal(opened.result.ok, true, JSON.stringify(opened.result));
    const createdSession = await postRpc(webUrl, cookie, "session/create", {
      workspaceId: opened.result.value.projectId,
    });
    assert.equal(
      createdSession.result.ok,
      true,
      JSON.stringify(createdSession.result),
    );
    const sessionId = createdSession.result.value.sessionId;
    const liveSession = ctx.sessions.get(sessionId);
    assert.ok(liveSession, "created session must be live in ctx.sessions");
    const liveAgent = ctx.agents?.get(sessionId) ?? {
      id: sessionId,
      session: liveSession,
    };

    const spaceRes = await postRpc(webUrl, cookie, "work/space", {
      action: "resolve",
      cwd: projectDir,
    });
    assert.equal(spaceRes.result.ok, true);
    const spaceId = spaceRes.result.value.space.id;

    const added = await postRpc(webUrl, cookie, "work/add", {
      spaceId,
      title: "Refactor work pre-step context",
      approve: true,
    });
    assert.equal(added.result.ok, true);
    const itemId = added.result.value.id;

    const started = await postRpc(webUrl, cookie, "work/start", {
      itemId,
      actor: `agent:${sessionId}`,
      sessionId,
    });
    assert.equal(started.result.ok, true);

    const baseUserMsg = {
      id: "user-msg-1",
      role: "user",
      content: [{ type: "text", text: "Continue the task" }],
      source: { kind: "user" },
    };

    const runPreStep = async (step) =>
      await ctx.waterfall(
        "agent/pre-step",
        {
          agent: liveAgent,
          messages: [baseUserMsg],
          turn: 1,
          step,
          signal: new AbortController().signal,
        },
        () =>
          Promise.resolve({
            kind: "enter",
            messages: [baseUserMsg],
          }),
      );

    const workContextMessages = (decision) =>
      decision.messages.filter(
        (msg) => msg.source?.kind === "metis-work-context",
      );

    // First pre-step injects a valid UserMessage snapshot containing the active item.
    const firstDecision = await runPreStep(1);
    assert.equal(firstDecision.kind, "enter");
    const firstWorkMsgs = workContextMessages(firstDecision);
    assert.equal(firstWorkMsgs.length, 1);
    const injected1 = firstWorkMsgs[0];
    assert.equal(injected1.role, "user");
    assert.equal(injected1.source.kind, "metis-work-context");
    assert.equal(injected1.source.form, "snapshot");
    assert.equal(injected1.content[0].type, "text");
    assert.match(injected1.content[0].text, new RegExp(itemId));
    assert.match(
      injected1.content[0].text,
      /Refactor work pre-step context/u,
    );

    // Second pre-step with unchanged state must NOT inject a duplicate snapshot.
    const secondDecision = await runPreStep(2);
    assert.equal(secondDecision.kind, "enter");
    assert.equal(
      workContextMessages(secondDecision).length,
      0,
      "unchanged work state must be deduplicated on subsequent pre-step",
    );

    // Update the item's plan, then trigger pre-step again -> updated snapshot injected.
    const planned = await postRpc(webUrl, cookie, "work/plan", {
      itemId,
      summary: "Updated plan for pre-step",
      steps: [
        { text: "Step one", done: true },
        { text: "Step two", done: false },
      ],
      expectedScope: ["src/work-plugin.ts"],
    });
    assert.equal(planned.result.ok, true);

    const thirdDecision = await runPreStep(3);
    assert.equal(thirdDecision.kind, "enter");
    const thirdWorkMsgs = workContextMessages(thirdDecision);
    assert.equal(
      thirdWorkMsgs.length,
      1,
      "plan change must trigger an updated context snapshot",
    );
    const injected3 = thirdWorkMsgs[0];
    assert.equal(injected3.source.kind, "metis-work-context");
    assert.match(injected3.content[0].text, /plan: 1\/2 steps/u);
  },
);

// =============================================================================
// 4. Zero-token `turn/end` auto-trace & lease renewal
// =============================================================================

test(
  "WorkPlugin records zero-token turn_trace on turn/end, refreshes lease, and skips duplicate trace after explicit work_handoff",
  { timeout: 60_000 },
  async (t) => {
    const projectDir = await mkdtemp(join(tmpdir(), "metis-work-trace-"));
    registerCleanup(t, () => rm(projectDir, { recursive: true, force: true }));

    const running = await startHost(t);
    const { ctx, webUrl, cookie } = running;
    const tools = ctx.get("tools");
    assert.ok(tools, "tools service must be active");

    const opened = await postRpc(webUrl, cookie, "project/open", {
      path: projectDir,
    });
    assert.equal(opened.result.ok, true, JSON.stringify(opened.result));
    const createdSession = await postRpc(webUrl, cookie, "session/create", {
      workspaceId: opened.result.value.projectId,
    });
    assert.equal(
      createdSession.result.ok,
      true,
      JSON.stringify(createdSession.result),
    );
    const sessionId = createdSession.result.value.sessionId;
    const liveSession = ctx.sessions.get(sessionId);
    assert.ok(liveSession, "created session must be live in ctx.sessions");

    const spaceRes = await postRpc(webUrl, cookie, "work/space", {
      action: "resolve",
      cwd: projectDir,
    });
    assert.equal(spaceRes.result.ok, true);
    const spaceId = spaceRes.result.value.space.id;

    const added = await postRpc(webUrl, cookie, "work/add", {
      spaceId,
      title: "Auto-trace lease test item",
      approve: true,
    });
    assert.equal(added.result.ok, true);
    const itemId = added.result.value.id;

    const started = await postRpc(webUrl, cookie, "work/start", {
      itemId,
      actor: `agent:${sessionId}`,
      sessionId,
      ttlMs: 30_000,
    });
    assert.equal(started.result.ok, true);
    const initialExpiresAt = Date.parse(
      started.result.value.lease.expiresAt,
    );
    assert.ok(Number.isFinite(initialExpiresAt));

    // Wait briefly so lease renewal produces a strictly newer expiration timestamp.
    await delay(30);

    // Turn 1: append real Session events (turn/start -> tool/call -> assistant/message -> turn/end)
    liveSession.append("turn/start", { turn: 1 });
    liveSession.append("tool/call", {
      turn: 1,
      step: 1,
      callId: "call-trace-1",
      name: "edit_file",
      arguments: JSON.stringify({
        file_path: "packages/metis-host/src/work-plugin.ts",
      }),
    });
    liveSession.append(
      "assistant/message",
      {
        turn: 1,
        step: 1,
        message: {
          role: "assistant",
          content: [
            {
              type: "text",
              text: "Updated auto-trace buffering for tool calls.",
            },
          ],
        },
        stream: [],
      },
      { surfaceOp: "append" },
    );
    liveSession.append("turn/end", {
      turn: 1,
      reason: { kind: "completed" },
    });

    const afterTurn1 = await postRpc(webUrl, cookie, "work/show", {
      itemId,
    });
    assert.equal(afterTurn1.result.ok, true);
    const handoffs1 = afterTurn1.result.value.handoffs;
    assert.equal(handoffs1.length, 1);
    assert.equal(handoffs1[0].kind, "turn_trace");
    assert.match(handoffs1[0].summary, /Turn 1/u);
    assert.match(handoffs1[0].summary, /edit_file/u);
    assert.match(
      handoffs1[0].summary,
      /packages\/metis-host\/src\/work-plugin\.ts/u,
    );
    assert.match(
      handoffs1[0].summary,
      /Updated auto-trace buffering for tool calls\./u,
    );
    assert.deepEqual(handoffs1[0].changedPaths, [
      "packages/metis-host/src/work-plugin.ts",
    ]);

    const leaseAfterTurn1 = Date.parse(
      afterTurn1.result.value.item.lease.expiresAt,
    );
    assert.ok(
      leaseAfterTurn1 > initialExpiresAt,
      `expected lease to be refreshed on turn 1 (${leaseAfterTurn1} > ${initialExpiresAt})`,
    );

    // Turn 2: explicit work_handoff is called during the turn -> turn/end refreshes
    // the lease without appending a redundant turn_trace entry.
    await delay(30);

    liveSession.append("turn/start", { turn: 2 });
    liveSession.append("tool/call", {
      turn: 2,
      step: 1,
      callId: "call-trace-2",
      name: "read_file",
      arguments: JSON.stringify({
        path: "packages/metis-host/src/work.ts",
      }),
    });

    const workHandoffTool = tools.get("work_handoff");
    assert.ok(workHandoffTool);
    await workHandoffTool.execute(
      {
        itemId,
        summary: "Explicit structured handoff during turn 2",
        nextStep: "Proceed to verification",
        changedPaths: ["packages/metis-host/src/work.ts"],
      },
      {
        agent: { id: sessionId, session: liveSession },
        signal: new AbortController().signal,
      },
    );

    const afterExplicitHandoff = await postRpc(
      webUrl,
      cookie,
      "work/show",
      {
        itemId,
      },
    );
    assert.equal(afterExplicitHandoff.result.ok, true);
    const leaseBeforeTurn2End = Date.parse(
      afterExplicitHandoff.result.value.item.lease.expiresAt,
    );

    await delay(30);

    liveSession.append(
      "assistant/message",
      {
        turn: 2,
        step: 1,
        message: {
          role: "assistant",
          content: [
            { type: "text", text: "Recorded explicit handoff." },
          ],
        },
        stream: [],
      },
      { surfaceOp: "append" },
    );
    liveSession.append("turn/end", {
      turn: 2,
      reason: { kind: "completed" },
    });

    const afterTurn2 = await postRpc(webUrl, cookie, "work/show", {
      itemId,
    });
    assert.equal(afterTurn2.result.ok, true);
    const handoffs2 = afterTurn2.result.value.handoffs;
    assert.equal(
      handoffs2.length,
      2,
      "turn/end must not add a redundant turn_trace after explicit work_handoff",
    );
    const kinds = handoffs2.map((h) => h.kind).sort();
    assert.deepEqual(kinds, ["handoff", "turn_trace"]);

    const leaseAfterTurn2 = Date.parse(
      afterTurn2.result.value.item.lease.expiresAt,
    );
    assert.ok(
      leaseAfterTurn2 > leaseBeforeTurn2End,
      `expected turn/end to refresh lease after explicit handoff (${leaseAfterTurn2} > ${leaseBeforeTurn2End})`,
    );
  },
);

// =============================================================================
// 5. Non-blocking async verification under Host event loop
// =============================================================================

test(
  "work/deliver runs command verification asynchronously without blocking concurrent Host RPCs",
  { timeout: 60_000 },
  async (t) => {
    const projectDir = await mkdtemp(
      join(tmpdir(), "metis-work-async-ver-"),
    );
    registerCleanup(t, () => rm(projectDir, { recursive: true, force: true }));

    const running = await startHost(t);
    const { webUrl, cookie } = running;

    const spaceRes = await postRpc(webUrl, cookie, "work/space", {
      action: "resolve",
      cwd: projectDir,
    });
    assert.equal(spaceRes.result.ok, true);
    const spaceId = spaceRes.result.value.space.id;

    const verifierDelayMs = 450;
    const sleepCommand = `"${process.execPath}" -e "setTimeout(() => process.exit(0), ${verifierDelayMs})"`;

    const added = await postRpc(webUrl, cookie, "work/add", {
      spaceId,
      title: "Async command verification task",
      approve: true,
      reviewPolicy: "auto",
      verification: {
        kind: "command",
        run: sleepCommand,
        cwd: projectDir,
        timeoutSec: 15,
      },
    });
    assert.equal(added.result.ok, true, JSON.stringify(added.result));
    const itemId = added.result.value.id;

    const started = await postRpc(webUrl, cookie, "work/start", {
      itemId,
      actor: "owner",
    });
    assert.equal(started.result.ok, true);

    const deliverStart = Date.now();
    const deliverPromise = postRpc(webUrl, cookie, "work/deliver", {
      itemId,
      summary: "Delivered with slow async verifier",
      howToExperience: "Check verification output",
    });

    // Give the deliver RPC a moment to spawn the verifier subprocess, then fire
    // concurrent status/list RPCs while verification is still in flight.
    await delay(40);
    let deliverSettled = false;
    deliverPromise.finally(() => {
      deliverSettled = true;
    });

    const concurrentStart = Date.now();
    const [statusRes, listRes] = await Promise.all([
      postRpc(webUrl, cookie, "work/status", { spaceId }),
      postRpc(webUrl, cookie, "work/list", { spaceId }),
    ]);
    const concurrentElapsedMs = Date.now() - concurrentStart;

    assert.equal(statusRes.result.ok, true);
    assert.equal(listRes.result.ok, true);
    assert.equal(
      deliverSettled,
      false,
      "concurrent status/list RPCs must finish while slow verifier is still running",
    );
    assert.ok(
      concurrentElapsedMs < verifierDelayMs - 100,
      `expected concurrent RPCs to complete quickly without event-loop blocking (took ${concurrentElapsedMs}ms)`,
    );

    const delivered = await deliverPromise;
    const deliverElapsedMs = Date.now() - deliverStart;
    assert.equal(
      delivered.result.ok,
      true,
      JSON.stringify(delivered.result),
    );
    assert.equal(
      delivered.result.value.delivery.verification.status,
      "passed",
    );
    assert.equal(delivered.result.value.delivery.verification.exitCode, 0);
    assert.equal(delivered.result.value.item.state, "done");
    assert.ok(
      deliverElapsedMs >= verifierDelayMs - 50,
      `expected deliver to wait for command verifier (took ${deliverElapsedMs}ms)`,
    );
  },
);

// =============================================================================
// 6. Security & turn-trace regressions (path containment, foreign lease, failed handoff)
// =============================================================================

test(
  "enforces artifact filePath containment, rejects foreign work_handoff releaseLease, and preserves turn_trace after failed work_handoff",
  { timeout: 60_000 },
  async (t) => {
    const outerDir = await mkdtemp(join(tmpdir(), "metis-work-sec-"));
    registerCleanup(t, () => rm(outerDir, { recursive: true, force: true }));

    const running = await startHost(t);
    const { ctx, webUrl, cookie } = running;
    const tools = ctx.get("tools");
    assert.ok(tools, "tools service must be active");

    const projectDir = join(outerDir, "space");
    await mkdir(projectDir, { recursive: true });
    const outsideFile = join(outerDir, "secret.txt");
    const insideFile = join(projectDir, "report.txt");
    await writeFile(outsideFile, "top-secret\n", "utf8");
    await writeFile(insideFile, "in-space-report\n", "utf8");

    const opened = await postRpc(webUrl, cookie, "project/open", {
      path: projectDir,
    });
    assert.equal(opened.result.ok, true, JSON.stringify(opened.result));
    const createdSession = await postRpc(webUrl, cookie, "session/create", {
      workspaceId: opened.result.value.projectId,
    });
    assert.equal(
      createdSession.result.ok,
      true,
      JSON.stringify(createdSession.result),
    );
    const sessionId = createdSession.result.value.sessionId;
    const liveSession = ctx.sessions.get(sessionId);
    assert.ok(liveSession);

    const spaceRes = await postRpc(webUrl, cookie, "work/space", {
      action: "resolve",
      cwd: projectDir,
    });
    assert.equal(spaceRes.result.ok, true);
    const spaceId = spaceRes.result.value.space.id;

    const added = await postRpc(webUrl, cookie, "work/add", {
      spaceId,
      title: "Artifact boundary & trace regression item",
      approve: true,
      reviewPolicy: "auto",
    });
    assert.equal(added.result.ok, true);
    const itemId = added.result.value.id;

    // 1) work/artifact put rejects traversal and outside-space absolute paths, accepts in-space path.
    const traversalPut = await postRpc(webUrl, cookie, "work/artifact", {
      action: "put",
      itemId,
      name: "escape.txt",
      filePath: "../secret.txt",
    });
    assert.equal(traversalPut.result.ok, false);
    assert.equal(traversalPut.result.error.code, "work/invalid-input");

    const outsidePut = await postRpc(webUrl, cookie, "work/artifact", {
      action: "put",
      itemId,
      name: "outside.txt",
      filePath: outsideFile,
    });
    assert.equal(outsidePut.result.ok, false);
    assert.equal(outsidePut.result.error.code, "work/invalid-input");

    const validPut = await postRpc(webUrl, cookie, "work/artifact", {
      action: "put",
      itemId,
      name: "report.txt",
      filePath: insideFile,
    });
    assert.equal(validPut.result.ok, true, JSON.stringify(validPut.result));

    // 2) Lease item to owner, then verify work_handoff(releaseLease: true) from agent session rejects with work/leased.
    const startedByOwner = await postRpc(webUrl, cookie, "work/start", {
      itemId,
      actor: "owner",
    });
    assert.equal(startedByOwner.result.ok, true);

    const workHandoffTool = tools.get("work_handoff");
    const workDeliverTool = tools.get("work_deliver");
    assert.ok(workHandoffTool);
    assert.ok(workDeliverTool);

    const execCtx = {
      agent: { id: sessionId, session: liveSession },
      signal: new AbortController().signal,
    };

    await assert.rejects(
      () =>
        workHandoffTool.execute(
          {
            itemId,
            summary: "Foreign agent attempting lease release",
            releaseLease: true,
          },
          execCtx,
        ),
      /work\/leased:/u,
    );

    // 3) Transfer lease to the agent session; simulate a failed work_handoff tool call during a turn
    //    and confirm turn/end still records an automatic turn_trace.
    const releasedByOwner = await postRpc(webUrl, cookie, "work/release", {
      itemId,
      force: true,
    });
    assert.equal(releasedByOwner.result.ok, true);

    const startedByAgent = await postRpc(webUrl, cookie, "work/start", {
      itemId,
      actor: `agent:${sessionId}`,
      sessionId,
    });
    assert.equal(startedByAgent.result.ok, true);

    liveSession.append("turn/start", { turn: 1 });
    liveSession.append("tool/call", {
      turn: 1,
      step: 1,
      callId: "call-edit-1",
      name: "edit_file",
      arguments: JSON.stringify({ path: "src/app.ts" }),
    });
    liveSession.append("tool/call", {
      turn: 1,
      step: 2,
      callId: "call-failed-handoff",
      name: "work_handoff",
      arguments: JSON.stringify({ itemId, summary: "   " }),
    });
    await assert.rejects(
      () => workHandoffTool.execute({ itemId, summary: "   " }, execCtx),
      /work\/invalid-input:/u,
    );
    liveSession.append("turn/end", {
      turn: 1,
      reason: { kind: "completed" },
    });

    const afterFailedHandoff = await postRpc(webUrl, cookie, "work/show", {
      itemId,
    });
    assert.equal(afterFailedHandoff.result.ok, true);
    assert.equal(
      afterFailedHandoff.result.value.handoffs.length,
      1,
      "failed work_handoff must not suppress turn/end auto turn_trace",
    );
    assert.equal(
      afterFailedHandoff.result.value.handoffs[0].kind,
      "turn_trace",
    );

    // 4) work_deliver rejects traversal and outside-space filePath, then succeeds with in-space filePath.
    await assert.rejects(
      () =>
        workDeliverTool.execute(
          {
            itemId,
            summary: "Attempt outside artifact read",
            howToExperience: "Check output",
            artifacts: [
              { name: "escape.txt", filePath: "../secret.txt" },
            ],
          },
          execCtx,
        ),
      /work\/invalid-input:/u,
    );
    await assert.rejects(
      () =>
        workDeliverTool.execute(
          {
            itemId,
            summary: "Attempt absolute outside artifact read",
            howToExperience: "Check output",
            artifacts: [
              { name: "outside.txt", filePath: outsideFile },
            ],
          },
          execCtx,
        ),
      /work\/invalid-input:/u,
    );

    const deliveredInside = await workDeliverTool.execute(
      {
        itemId,
        summary: "Delivered with valid in-space artifact",
        howToExperience: "Read report.txt",
        artifacts: [{ name: "report.txt", filePath: "report.txt" }],
      },
      execCtx,
    );
    assert.equal(deliveredInside.item.state, "done");
    assert.equal(deliveredInside.artifacts.length, 1);
  },
);
