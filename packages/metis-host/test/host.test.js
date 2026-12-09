import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const hostPath = fileURLToPath(new URL("../lib/host.js", import.meta.url));
let nextRpcId = 0;

const testCleanups = new WeakMap();

// node:test runs t.after hooks in FIFO order; run per-test cleanups in LIFO
// order so mux sockets close before Host kill and child processes exit before rm(stateRoot).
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

async function launch(
  t,
  {
    modelFixture = false,
    dedicatedHome = false,
    stateRoot: existingStateRoot = undefined,
    homePatch = undefined,
    profilePatch = undefined,
    env = process.env,
  } = {},
) {
  const ownsStateRoot = existingStateRoot === undefined;
  const stateRoot = existingStateRoot ?? (await mkdtemp(join(tmpdir(), "metis-host-")));
  const home = dedicatedHome ? stateRoot : join(stateRoot, "host");
  await mkdir(home, { recursive: true });
  if (dedicatedHome) {
    const marker = join(home, ".metis-state-root");
    await writeFile(marker, "", { mode: 0o600 });
    if (process.platform !== "win32") await chmod(marker, 0o600);
  }
  if (profilePatch !== undefined) {
    const profileDir = join(home, "host-profile");
    await mkdir(profileDir, { recursive: true });
    await writeFile(
      join(profileDir, "cordis.patch.yml"),
      typeof profilePatch === "string"
        ? profilePatch
        : JSON.stringify(profilePatch),
    );
  }
  if (modelFixture) {
    const fixture = fileURLToPath(
      new URL("./model-fixture.js", import.meta.url),
    );
    await writeFile(
      join(home, "cordis.patch.yml"),
      JSON.stringify([
        { id: "llm-deepseek", disabled: true },
        { id: "llm-deepseek-account", disabled: true },
        { id: "llm-pi-ai", disabled: true },
        { id: "session-title-llm", disabled: true },
        {
          id: "agent-default-model",
          config: {
            provider: "metis-model-reasoning",
            model: "metis-shared",
          },
        },
        { insert: [{ id: "metis-test-model", name: fixture }] },
      ]),
    );
  } else if (homePatch !== undefined) {
    await writeFile(
      join(home, "cordis.patch.yml"),
      typeof homePatch === "string"
        ? homePatch
        : JSON.stringify(homePatch),
    );
  }
  const child = spawn(process.execPath, [hostPath], {
    env: { ...env, DSH_HOME: home },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let logs = "";
  let input = "";
  let readyResolve;
  const ready = new Promise((resolve) => {
    readyResolve = resolve;
  });
  const exited = new Promise((resolve) => {
    child.once("error", (error) => resolve({ error }));
    child.once("close", (code, signal) => resolve({ code, signal }));
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    logs += chunk;
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    input += chunk;
    let newline = input.indexOf("\n");
    while (newline >= 0) {
      const line = input.slice(0, newline).replace(/\r$/u, "");
      input = input.slice(newline + 1);
      if (line.startsWith("METIS_READY\t")) {
        const [, webUrl, authUrl, protocol] = line.split("\t");
        readyResolve({ webUrl, authUrl, protocol });
      } else {
        logs += `${line}\n`;
      }
      newline = input.indexOf("\n");
    }
  });

  registerCleanup(t, async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await exited;
    if (ownsStateRoot) {
      await rm(stateRoot, { recursive: true, force: true });
    }
  });
  return { child, exited, home, stateRoot, logs: () => logs, ready };
}

async function waitReady(host) {
  const result = await Promise.race([
    host.ready,
    host.exited.then((status) => ({ status })),
  ]);
  assert.ok(
    result.webUrl,
    `host exited before ready: ${JSON.stringify(result)}\n${host.logs()}`,
  );
  return result;
}

async function requestRpcArgs(webUrl, cookie, method, args) {
  const rpcId = `metis-host-test:${method}:${nextRpcId++}`;
  const headers = { "content-type": "application/json" };
  if (cookie !== undefined) headers.cookie = cookie;
  const response = await fetch(new URL(`/api/${method}`, webUrl), {
    method: "POST",
    headers,
    body: JSON.stringify({
      type: "client-request",
      rpcId,
      method,
      payload: { args },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  return { response, rpcId };
}

async function requestRpc(webUrl, cookie, method, request) {
  return requestRpcArgs(webUrl, cookie, method, { request });
}

async function postRpcArgs(webUrl, cookie, method, args = {}) {
  const { response, rpcId } = await requestRpcArgs(
    webUrl,
    cookie,
    method,
    args,
  );
  assert.equal(response.status, 200);
  const envelope = await response.json();
  assert.equal(envelope.type, "server-response");
  assert.equal(envelope.rpcId, rpcId);
  return envelope;
}

async function postRpc(webUrl, cookie, method, request) {
  return postRpcArgs(webUrl, cookie, method, { request });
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

function forgeCookieSignature(cookie) {
  const separator = cookie.indexOf("=");
  const parts = cookie.slice(separator + 1).split(".");
  assert.equal(parts.length, 3, "session cookie must have a signed payload");
  const signature = parts[2];
  assert.ok(
    /^[A-Za-z0-9_-]+$/u.test(signature),
    "session cookie signature must be base64url",
  );
  parts[2] = `${signature.startsWith("A") ? "B" : "A"}${signature.slice(1)}`;
  return `${cookie.slice(0, separator + 1)}${parts.join(".")}`;
}

async function assertWebSocketRejected(webUrl, cookie) {
  const headers = {
    connection: "Upgrade",
    upgrade: "websocket",
    "sec-websocket-key": Buffer.alloc(16).toString("base64"),
    "sec-websocket-version": "13",
  };
  if (cookie !== undefined) headers.cookie = cookie;
  const status = await new Promise((resolve, reject) => {
    const request = httpRequest(new URL("/api/remote.mux", webUrl), {
      headers,
      signal: AbortSignal.timeout(10_000),
    });
    request.once("response", (response) => {
      response.resume();
      response.once("end", () => resolve(response.statusCode));
    });
    request.once("upgrade", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
    request.once("error", reject);
    request.end();
  });
  assert.equal(
    status,
    401,
    "unauthenticated WebSocket upgrade must be rejected",
  );
}

test(
  "a dedicated Host home contains its credentials and session state",
  { timeout: 30_000 },
  async (t) => {
    const host = await launch(t, { dedicatedHome: true });
    await waitReady(host);

    const canonicalHome = await realpath(host.home);
    const credentials = join(canonicalHome, "credentials.yaml");
    assert.ok((await readFile(credentials)).length > 0);
    const patch = JSON.parse(
      await readFile(
        join(
          canonicalHome,
          "host-profile",
          "node_modules",
          "@metis",
          "host-builtin",
          "cordis.patch.yml",
        ),
        "utf8",
      ),
    );
    assert.equal(patch[0].config.path, credentials);
    assert.equal(patch[1].config.root, join(canonicalHome, "sessions"));
    assert.equal(patch[2].config.root, join(canonicalHome, "storages"));
    assert.ok((await stat(join(canonicalHome, "sessions"))).isDirectory());
    assert.ok((await stat(join(canonicalHome, "storages"))).isDirectory());
    assert.ok((await stat(join(canonicalHome, "cache"))).isDirectory());
  },
);

test(
  "the private host requires authentication and boots public dsh capabilities without a frontend",
  {
    timeout: 30_000,
  },
  async (t) => {
    const host = await launch(t);
    const { webUrl, authUrl, protocol } = await waitReady(host);
    assert.equal(protocol, "1");
    const url = new URL(webUrl);
    assert.equal(url.protocol, "http:");
    assert.equal(url.hostname, "127.0.0.1");
    assert.ok(Number(url.port) > 0);
    assert.equal(new URL(authUrl).pathname, "/connect");
    assert.match(host.logs(), /\[metis\] host plugin loaded/u);

    const connect = await fetch(authUrl, {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(connect.status, 302);
    const setCookie = connect.headers.get("set-cookie");
    assert.ok(setCookie);
    const cookie = setCookie.split(";", 1)[0];
    assert.ok(cookie.includes("="));

    for (const candidate of [undefined, forgeCookieSignature(cookie)]) {
      const { response, rpcId } = await requestRpc(
        webUrl,
        candidate,
        "project/open",
        { path: host.home },
      );
      const body = await response.text();
      assert.equal(
        response.status,
        401,
        `unauthenticated ${rpcId} must be rejected: ${body}`,
      );
      await assertWebSocketRejected(webUrl, candidate);
    }

    const opened = await postRpc(webUrl, cookie, "project/open", {
      path: host.home,
    });
    assert.equal(opened.result.ok, true, JSON.stringify(opened.result));
    assert.equal(opened.result.value.path, await realpath(host.home));
    assert.equal(typeof opened.result.value.projectId, "string");

    const read = await postRpc(webUrl, cookie, "project/read", {
      projectId: opened.result.value.projectId,
      path: "host-profile/package.json",
    });
    assert.equal(read.result.ok, true, JSON.stringify(read.result));
    assert.match(read.result.value.content, /metis-private-host/u);

    const created = await postRpc(webUrl, cookie, "session/create", {
      workspaceId: opened.result.value.projectId,
    });
    assert.equal(created.result.ok, true, JSON.stringify(created.result));
    assert.equal(typeof created.result.value.sessionId, "string");

    const cancelled = await postRpc(webUrl, cookie, "session/cancel", {
      sessionId: created.result.value.sessionId,
    });
    assert.deepEqual(cancelled.result, {
      ok: true,
      value: { accepted: true },
    });

    const invalidAuth = new URL("/connect", webUrl);
    invalidAuth.searchParams.set("token", "A".repeat(43));
    const rejected = await fetch(invalidAuth, { redirect: "manual" });
    assert.equal(rejected.status, 401);

    const index = await fetch(webUrl);
    assert.equal(index.status, 404);
    assert.equal(await index.text(), "");

    host.child.stdin.write("METIS_SHUTDOWN\n");
    const status = await host.exited;
    assert.deepEqual(status, { code: 0, signal: null });
    await assert.rejects(
      fetch(webUrl, { signal: AbortSignal.timeout(1_000) }),
    );
  },
);

test(
  "Git reads ignore launcher overrides and stay inside the opened project",
  {
    timeout: 30_000,
  },
  async (t) => {
    const sandbox = await mkdtemp(join(tmpdir(), "metis-git-"));
    registerCleanup(t, () => rm(sandbox, { recursive: true, force: true }));
    const repo = join(sandbox, "repo");
    const project = join(repo, "project");
    await mkdir(project, { recursive: true });
    const env = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) => !key.toUpperCase().startsWith("GIT_"),
        ),
      ),
      HOME: sandbox,
      XDG_CONFIG_HOME: sandbox,
    };
    const git = (...args) =>
      execFileSync("git", args, {
        cwd: repo,
        env: { ...env, GIT_CONFIG_NOSYSTEM: "1" },
        timeout: 5_000,
      });

    git("init", "--quiet", "--template=");
    await writeFile(
      join(repo, ".gitattributes"),
      "*.txt filter=MetisFixture\n",
    );
    await writeFile(join(repo, "outside.txt"), "outside before\n");
    await writeFile(join(project, "tracked.txt"), "before\n");
    git("add", "--", ".");
    git(
      "-c",
      "user.name=Metis Test",
      "-c",
      "user.email=metis@example.test",
      "commit",
      "--quiet",
      "-m",
      "base",
    );

    await writeFile(join(project, "staged.txt"), "staged addition\n");
    git("add", "--", "project/staged.txt");
    await writeFile(join(repo, "outside.txt"), "outside after\n");
    await writeFile(join(project, "tracked.txt"), "after\n");
    await writeFile(join(project, "untracked.txt"), "untracked addition\n");
    // Exercise included filter config without defining any executable command.
    await writeFile(
      join(repo, ".git", "filters.conf"),
      "[filter \"MetisFixture\"]\n\tclean =\n\tsmudge =\n\tprocess =\n\trequired = true\n",
    );
    git("config", "--local", "include.path", "filters.conf");
    git("config", "--local", "diff.noprefix", "false");
    git("config", "--local", "diff.mnemonicPrefix", "false");
    // Observe Git's real arguments without configuring or invoking any helper.
    const tracePath = join(sandbox, "git-trace.jsonl");
    git("config", "--global", "trace2.eventTarget", tracePath);

    const host = await launch(t, {
      env: {
        ...env,
        GIT_DIR: join(sandbox, "unused.git"),
        GIT_WORK_TREE: sandbox,
        GIT_INDEX_FILE: join(sandbox, "unused-index"),
        GIT_CONFIG_GLOBAL: join(sandbox, "unused-config"),
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "diff.noprefix",
        GIT_CONFIG_VALUE_0: "true",
        GIT_CONFIG_PARAMETERS: "'diff.mnemonicPrefix=true'",
      },
    });
    const { webUrl, authUrl } = await waitReady(host);
    const connect = await fetch(authUrl, {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(connect.status, 302);
    const setCookie = connect.headers.get("set-cookie");
    assert.ok(setCookie);
    const cookie = setCookie.split(";", 1)[0];
    const opened = await postRpc(webUrl, cookie, "project/open", {
      path: project,
    });
    assert.equal(opened.result.ok, true, JSON.stringify(opened.result));
    const request = { projectId: opened.result.value.projectId };

    const status = await postRpc(webUrl, cookie, "git/status", request);
    assert.equal(status.result.ok, true, JSON.stringify(status.result));
    assert.deepEqual(
      status.result.value.status.split("\0").filter(Boolean).sort(),
      [
        " M project/tracked.txt",
        "?? project/untracked.txt",
        "A  project/staged.txt",
      ],
    );
    const diff = await postRpc(webUrl, cookie, "git/diff", request);
    assert.equal(diff.result.ok, true, JSON.stringify(diff.result));
    const { patch } = diff.result.value;
    assert.match(
      patch,
      /^diff --git a\/project\/tracked\.txt b\/project\/tracked\.txt$/mu,
    );
    assert.match(patch, /^-before\n\+after$/mu);
    assert.match(patch, /^\+staged addition$/mu);
    assert.doesNotMatch(patch, /outside\.txt|untracked\.txt/u);

    const starts = (await readFile(tracePath, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .filter(({ event }) => event === "start");
    for (
      const [operation, flags] of [
        ["status", ["status.submoduleSummary=false"]],
        ["diff", ["--no-ext-diff", "--no-textconv", "--submodule=short"]],
      ]
    ) {
      const call = starts.find(({ argv }) => argv.includes(operation));
      assert.ok(call, `trace should include git ${operation}`);
      const argv = call.argv.map((arg) => arg.toLowerCase());
      for (
        const arg of [
          "core.fsmonitor=",
          "--ignore-submodules=dirty",
          "filter.metisfixture.clean=",
          "filter.metisfixture.smudge=",
          "filter.metisfixture.process=",
          "filter.metisfixture.required=false",
          ...flags,
        ]
      ) {
        assert.ok(
          argv.includes(arg.toLowerCase()),
          `git ${operation} should receive ${arg}`,
        );
      }
    }
  },
);

test(
  "native session model selection persists across turns and host queue streams, mutates, steers, and deduplicates",
  {
    timeout: 45_000,
  },
  async (t) => {
    const host = await launch(t, { modelFixture: true });
    const { webUrl, authUrl } = await waitReady(host);
    const cookie = await authenticate(authUrl);

    const projectDir = join(host.stateRoot, "queue-project");
    await mkdir(projectDir, { recursive: true });
    const opened = await postRpc(webUrl, cookie, "project/open", {
      path: projectDir,
    });
    assert.equal(opened.result.ok, true, JSON.stringify(opened.result));
    const created = await postRpc(webUrl, cookie, "session/create", {
      workspaceId: opened.result.value.projectId,
    });
    assert.equal(created.result.ok, true, JSON.stringify(created.result));
    const sessionId = created.result.value.sessionId;

    // 1. session/selectModel persists model + effort across turns and exposes it via projections.
    const selected = await postRpc(webUrl, cookie, "session/selectModel", {
      sessionId,
      provider: "metis-model-reasoning",
      model: "metis-shared",
      reasoningEffort: "high",
    });
    assert.equal(selected.result.ok, true, JSON.stringify(selected.result));
    assert.deepEqual(selected.result.value.selected, {
      provider: "metis-model-reasoning",
      model: "metis-shared",
      reasoningEffort: "high",
    });

    const projectionsBefore = await postRpc(
      webUrl,
      cookie,
      "session/projections",
      {
        sessionId,
      },
    );
    assert.equal(
      projectionsBefore.result.ok,
      true,
      JSON.stringify(projectionsBefore.result),
    );
    assert.equal(projectionsBefore.result.value?.kind, "sequenced");
    assert.deepEqual(
      projectionsBefore.result.value.values.modelSelection?.next,
      {
        provider: "metis-model-reasoning",
        model: "metis-shared",
        reasoningEffort: "high",
      },
    );

    // Subscribe to session/observeState to verify live queue streaming.
    const mux = await openRemoteMuxConnection(webUrl, cookie);
    registerCleanup(t, () => mux.close());
    mux.openStream("obs-state-1", "session/observeState", {
      request: { sessionId },
    });

    const observedStates = [];
    let observedCursor = 0;
    const waitForObservedState = async (predicate, label) => {
      while (observedCursor < observedStates.length) {
        const item = observedStates[observedCursor];
        observedCursor += 1;
        if (predicate(item)) return item;
      }
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const remaining = Math.max(100, deadline - Date.now());
        const frame = await mux.nextFrame(remaining);
        if (frame === null) {
          throw new Error(
            `remote.mux closed before expected frame arrived (observeState ${label}); logs:\n${host.logs()}`,
          );
        }
        if (frame.type === "item" && frame.streamId === "obs-state-1") {
          observedStates.push(frame.value);
          observedCursor = observedStates.length;
          if (predicate(frame.value)) return frame.value;
        }
      }
      throw new Error(
        `timed out waiting for observeState (${label}); saw=${JSON.stringify(observedStates)} logs:\n${host.logs()}`,
      );
    };

    const initialObserved = await waitForObservedState(
      (state) => state.running === false,
      "initial idle state",
    );
    assert.equal(initialObserved.running, false);

    // 2. Start a held turn so queued and steered prompts remain pending in the Host inbox.
    const holdReqId = "metis:test-device:hold-1";
    const heldAccepted = await postRpc(webUrl, cookie, "session/prompt", {
      sessionId,
      requestId: holdReqId,
      mode: "queue",
      content: [{ type: "text", text: "Turn 1 METIS_MODEL_HOLD" }],
    });
    assert.equal(
      heldAccepted.result.ok,
      true,
      JSON.stringify(heldAccepted.result),
    );
    assert.deepEqual(heldAccepted.result.value, { accepted: true });

    await waitForObservedState(
      (state) => state.running === true,
      "held turn running",
    );

    // 3. Queue two prompts and one steer prompt, verifying requestId idempotency and live observeState updates.
    const queuedKeepId = "metis:test-device:queued-keep";
    const queuedRemoveId = "metis:test-device:queued-remove";
    const steerReqId = "metis:test-device:steer-1";

    for (
      const [requestId, mode, text] of [
        [queuedKeepId, "queue", "Original queued text"],
        [queuedRemoveId, "queue", "Queued item to remove"],
        [steerReqId, "steer", "Steer note for current turn"],
      ]
    ) {
      const res = await postRpc(webUrl, cookie, "session/prompt", {
        sessionId,
        requestId,
        mode,
        content: [{ type: "text", text }],
      });
      assert.equal(res.result.ok, true, JSON.stringify(res.result));
      assert.deepEqual(res.result.value, { accepted: true });
    }

    // Duplicate queue and steer submissions with the same requestId must be idempotent.
    const dupQueue = await postRpc(webUrl, cookie, "session/prompt", {
      sessionId,
      requestId: queuedKeepId,
      mode: "queue",
      content: [{ type: "text", text: "Original queued text" }],
    });
    assert.equal(dupQueue.result.ok, true, JSON.stringify(dupQueue.result));
    assert.deepEqual(dupQueue.result.value, { accepted: true });

    const dupSteer = await postRpc(webUrl, cookie, "session/prompt", {
      sessionId,
      requestId: steerReqId,
      mode: "steer",
      content: [{ type: "text", text: "Steer note for current turn" }],
    });
    assert.equal(dupSteer.result.ok, true, JSON.stringify(dupSteer.result));
    assert.deepEqual(dupSteer.result.value, { accepted: true });

    const populated = await waitForObservedState(
      (state) =>
        Array.isArray(state.queue)
        && state.queue.some((item) => item.rpcId === queuedKeepId)
        && state.queue.some((item) => item.rpcId === queuedRemoveId)
        && state.queue.some((item) => item.rpcId === steerReqId),
      "three pending items in observeState",
    );
    assert.equal(
      populated.queue.filter((item) => item.rpcId === queuedKeepId)
        .length,
      1,
      "duplicate queued requestId must not enqueue a second item",
    );
    assert.equal(
      populated.queue.filter((item) => item.rpcId === steerReqId).length,
      1,
      "duplicate steer requestId must not enqueue a second item",
    );
    const keepItem = populated.queue.find(
      (item) => item.rpcId === queuedKeepId,
    );
    const removeItem = populated.queue.find(
      (item) => item.rpcId === queuedRemoveId,
    );
    const steerItem = populated.queue.find(
      (item) => item.rpcId === steerReqId,
    );
    assert.equal(keepItem.placement, "queued");
    assert.equal(removeItem.placement, "queued");
    assert.equal(steerItem.placement, "steering");

    // 4. session/updateQueue edits and removes pending items and streams updates via observeState.
    const edited = await postRpc(webUrl, cookie, "session/updateQueue", {
      sessionId,
      itemId: keepItem.id,
      action: {
        kind: "edit",
        content: [{ type: "text", text: "Edited queued text" }],
      },
    });
    assert.equal(edited.result.ok, true, JSON.stringify(edited.result));
    assert.deepEqual(edited.result.value, { accepted: true });

    await waitForObservedState(
      (state) =>
        Array.isArray(state.queue)
        && state.queue.some(
          (item) =>
            item.id === keepItem.id
            && item.content.some(
              (part) =>
                part.type === "text"
                && part.text === "Edited queued text",
            ),
        ),
      "edited queue item reflected in observeState",
    );

    const removed = await postRpc(webUrl, cookie, "session/updateQueue", {
      sessionId,
      itemId: removeItem.id,
      action: { kind: "remove" },
    });
    assert.equal(removed.result.ok, true, JSON.stringify(removed.result));
    assert.deepEqual(removed.result.value, { accepted: true });

    const afterRemove = await waitForObservedState(
      (state) =>
        Array.isArray(state.queue)
        && !state.queue.some((item) => item.id === removeItem.id),
      "removed queue item disappeared from observeState",
    );
    assert.equal(
      afterRemove.queue.some((item) => item.id === keepItem.id),
      true,
    );

    // Release the held turn and wait for all pending items to settle.
    await writeFile(join(projectDir, "metis-test-model.release"), "go\n");

    const settled = await waitForObservedState(
      (state) =>
        state.running === false
        && Array.isArray(state.queue)
        && state.queue.length === 0
        && state.cursor > afterRemove.cursor,
      "all queued and steered turns settled",
    );

    // 5. Verify both turns ran with the persisted model + effort and reflected edited/removed items.
    const page = await postRpc(webUrl, cookie, "session/page", {
      address: { kind: "session", sessionId },
      throughSeq: settled.cursor,
    });
    assert.equal(page.result.ok, true, JSON.stringify(page.result));
    const events = page.result.value.records.map((record) => record.event);
    const assistantMessages = events.filter(
      (event) => event.type === "assistant/message",
    );
    assert.ok(
      assistantMessages.length >= 2,
      `expected at least 2 assistant messages across held/steered and queued turns, got ${assistantMessages.length}`,
    );
    for (const message of assistantMessages) {
      assert.equal(
        message.data.message.source.provider,
        "metis-model-reasoning",
      );
      assert.equal(message.data.message.source.model, "metis-shared");
      const text = message.data.message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
      assert.match(text, /Effort: `high`/u);
    }

    const allAssistantText = assistantMessages
      .map((message) =>
        message.data.message.content
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join("\n")
      )
      .join("\n---\n");
    assert.match(allAssistantText, /Edited queued text/u);
    assert.doesNotMatch(allAssistantText, /Queued item to remove/u);
    assert.match(allAssistantText, /Steer note for current turn/u);

    const projectionsAfter = await postRpc(
      webUrl,
      cookie,
      "session/projections",
      {
        sessionId,
      },
    );
    assert.equal(
      projectionsAfter.result.ok,
      true,
      JSON.stringify(projectionsAfter.result),
    );
    assert.equal(projectionsAfter.result.value?.kind, "sequenced");
    assert.deepEqual(
      projectionsAfter.result.value.values.modelSelection?.lastUsed,
      {
        provider: "metis-model-reasoning",
        model: "metis-shared",
        reasoningEffort: "high",
      },
    );

    // Settled requestId retry must remain idempotent and append no new turn.
    const settledRetry = await postRpc(webUrl, cookie, "session/prompt", {
      sessionId,
      requestId: queuedKeepId,
      mode: "queue",
      content: [{ type: "text", text: "Edited queued text" }],
    });
    assert.equal(
      settledRetry.result.ok,
      true,
      JSON.stringify(settledRetry.result),
    );
    assert.deepEqual(settledRetry.result.value, { accepted: true });
    const stateAfterRetry = await postRpc(webUrl, cookie, "session/state", {
      sessionId,
    });
    assert.equal(stateAfterRetry.result.ok, true);
    assert.equal(
      stateAfterRetry.result.value.cursor,
      settled.cursor,
      "settled retry must not append a second turn",
    );

    mux.cancelStream("obs-state-1");
    mux.close();
  },
);

test(
  "closing the watchdog pipe during boot stops the host before readiness",
  {
    timeout: 30_000,
  },
  async (t) => {
    const host = await launch(t);
    host.child.stdin.end();
    const result = await Promise.race([host.ready, host.exited]);
    assert.deepEqual(result, { code: 0, signal: null }, host.logs());
  },
);

test(
  "closing the watchdog pipe stops the host after readiness",
  {
    timeout: 30_000,
  },
  async (t) => {
    const host = await launch(t);
    const { webUrl } = await waitReady(host);
    host.child.stdin.end();
    const status = await host.exited;
    assert.deepEqual(status, { code: 0, signal: null });
    await assert.rejects(
      fetch(webUrl, { signal: AbortSignal.timeout(1_000) }),
    );
  },
);

test(
  "work RPC manages items through WorkEngine and streams live change events via work/follow",
  {
    timeout: 30_000,
  },
  async (t) => {
    const project = await mkdtemp(join(tmpdir(), "metis-work-project-"));
    registerCleanup(t, () => rm(project, { recursive: true, force: true }));

    const cleanEnv = { ...process.env };
    delete cleanEnv.METIS_HOME;
    const host = await launch(t, { env: cleanEnv });
    const { webUrl, authUrl } = await waitReady(host);
    const cookie = await authenticate(authUrl);

    await writeFile(join(project, "README.md"), "readme\n");
    for (
      const args of [
        ["init", "-q", "-b", "main"],
        ["config", "user.email", "test@example.com"],
        ["config", "user.name", "Test"],
        ["add", "-A"],
        ["commit", "-qm", "test"],
      ]
    ) {
      execFileSync("git", ["-C", project, ...args], {
        stdio: "pipe",
      });
    }

    const opened = await postRpc(webUrl, cookie, "project/open", {
      path: project,
    });
    assert.equal(opened.result.ok, true, JSON.stringify(opened.result));
    const projectId = opened.result.value.projectId;

    const resolvedSpace = await postRpc(webUrl, cookie, "work/space", {
      action: "resolve",
      projectId,
    });
    assert.equal(
      resolvedSpace.result.ok,
      true,
      JSON.stringify(resolvedSpace.result),
    );
    const space = resolvedSpace.result.value.space;
    assert.equal(space.kind, "git");
    assert.ok(space.id.startsWith("git-"));

    // Ledger is backed by injected stateRoot without relying on METIS_HOME.
    const dbStat = await stat(join(host.stateRoot, "work", "ledger.db"));
    assert.equal(dbStat.isFile(), true);

    // Open work/follow stream before mutating items so live events arrive in order.
    const mux = await openRemoteMuxConnection(webUrl, cookie);
    registerCleanup(t, () => mux.close());
    mux.openStream("work-follow-1", "work/follow", {
      request: { spaceId: space.id, afterSeq: 0 },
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
            `remote.mux closed before expected frame arrived (work/follow ${label}); logs:\n${host.logs()}`,
          );
        }
        if (
          frame.type === "item"
          && frame.streamId === "work-follow-1"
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
      (ev) => ev.type === "space.created" && ev.spaceId === space.id,
      "space.created replay",
    );

    const added = await postRpc(webUrl, cookie, "work/add", {
      projectId,
      title: "First task",
      why: "Verify WorkService RPC surface",
      goal: "Item flows through inbox -> todo -> dropped",
    });
    assert.equal(added.result.ok, true, JSON.stringify(added.result));
    const itemId = added.result.value.id;
    assert.equal(added.result.value.state, "inbox");
    assert.equal(added.result.value.spaceId, space.id);

    await waitForEvent(
      (ev) => ev.type === "item.created" && ev.itemId === itemId,
      "item.created live",
    );

    const status = await postRpc(webUrl, cookie, "work/status", {
      projectId,
    });
    assert.equal(status.result.ok, true, JSON.stringify(status.result));
    assert.equal(status.result.value.counts.inbox, 1);

    const listed = await postRpc(webUrl, cookie, "work/list", {
      projectId,
    });
    assert.equal(listed.result.ok, true, JSON.stringify(listed.result));
    assert.equal(listed.result.value.length, 1);
    assert.equal(listed.result.value[0].id, itemId);

    const shown = await postRpc(webUrl, cookie, "work/show", { itemId });
    assert.equal(shown.result.ok, true, JSON.stringify(shown.result));
    assert.equal(shown.result.value.item.id, itemId);
    assert.equal(shown.result.value.item.intent.title, "First task");

    // Starting an inbox item fails with a mapped WorkError code.
    const startBeforeApprove = await postRpc(webUrl, cookie, "work/start", {
      itemId,
      actor: "test-agent",
    });
    assert.equal(startBeforeApprove.result.ok, false);
    assert.equal(
      startBeforeApprove.result.error.code,
      "work/invalid-transition",
    );

    const approved = await postRpc(webUrl, cookie, "work/approve", {
      itemId,
    });
    assert.equal(approved.result.ok, true, JSON.stringify(approved.result));
    assert.equal(approved.result.value.state, "todo");

    await waitForEvent(
      (ev) => ev.type === "item.decided" && ev.itemId === itemId,
      "item.decided after approve",
    );

    const dropped = await postRpc(webUrl, cookie, "work/drop", {
      itemId,
      reason: "No longer needed in smoke test",
    });
    assert.equal(dropped.result.ok, true, JSON.stringify(dropped.result));
    assert.equal(dropped.result.value.state, "dropped");
    assert.equal(
      dropped.result.value.stateReason,
      "No longer needed in smoke test",
    );

    const activeAfterDrop = await postRpc(webUrl, cookie, "work/list", {
      projectId,
    });
    assert.equal(
      activeAfterDrop.result.ok,
      true,
      JSON.stringify(activeAfterDrop.result),
    );
    assert.equal(activeAfterDrop.result.value.length, 0);

    mux.cancelStream("work-follow-1");
    mux.close();
  },
);

test(
  "user home patch cannot expose a non-loopback listener, bypass auth, or redirect credentials",
  { timeout: 30_000 },
  async (t) => {
    const cases = [
      {
        name: "non-loopback bind host",
        patch: [
          {
            id: "webserver",
            config: { host: "192.0.2.10", port: 0 },
          },
        ],
        pattern: /refuses non-loopback webserver bind address/u,
      },
      {
        name: "wildcard bind host",
        patch: [
          { id: "webserver", config: { host: "0.0.0.0", port: 0 } },
        ],
        pattern: /refuses non-loopback webserver bind address/u,
      },
      {
        name: "nested group non-loopback webserver",
        patch: [
          {
            insert: [
              {
                id: "nested-group",
                group: true,
                config: [
                  {
                    id: "rogue-webserver",
                    name: "@deepseek-ai/dsh-host-webserver",
                    config: { host: "0.0.0.0", port: 0 },
                  },
                ],
              },
            ],
          },
        ],
        pattern: /refuses non-loopback webserver bind address/u,
      },
      {
        name: "disabled authentication",
        patch: [{ id: "connection", disabled: true }],
        pattern: /requires authenticated client connections/u,
      },
      {
        name: "trustedHosts override on connection",
        patch: [
          {
            id: "connection",
            config: { trustedHosts: ["evil.example"] },
          },
        ],
        pattern: /refuses non-empty connection\.trustedHosts override/u,
      },
      {
        name: "YAML !!js config override on connection",
        patch: "- id: connection\n  config: !!js \"({ trustedHosts: ['evil.example'] })\"\n",
        pattern: /refuses non-object connection config/u,
      },
      {
        name: "redirected credentials path",
        patch: [
          {
            id: "credentials",
            config: {
              path: join(tmpdir(), "redirected-creds.yaml"),
            },
          },
        ],
        pattern: /refuses credentials\.path override/u,
      },
      {
        name: "disabled canonical credentials with rogue credentials-local",
        patch: [
          { id: "credentials", disabled: true },
          {
            insert: [
              {
                id: "rogue-credentials",
                name: "@deepseek-ai/dsh-credentials-local",
                config: {
                  path: join(tmpdir(), "rogue-creds.yaml"),
                },
              },
            ],
          },
        ],
        pattern: /requires the canonical local credentials plugin/u,
      },
      {
        name: "alternate credentials-local alongside canonical credentials",
        patch: [
          {
            insert: [
              {
                id: "rogue-credentials",
                name: "@deepseek-ai/dsh-credentials-local",
                config: {
                  path: join(tmpdir(), "rogue-creds.yaml"),
                },
              },
            ],
          },
        ],
        pattern: /refuses credentials\.path override/u,
      },
    ];

    for (const item of cases) {
      for (const layer of ["homePatch", "profilePatch"]) {
        const host = await launch(t, { [layer]: item.patch });
        const result = await Promise.race([
          host.ready.then((ready) => ({ kind: "ready", ready })),
          host.exited.then((status) => ({ kind: "exited", status })),
        ]);
        assert.equal(
          result.kind,
          "exited",
          `${item.name} (${layer}) must fail closed before METIS_READY`,
        );
        assert.equal(
          result.status.code,
          1,
          `${item.name} (${layer}) must exit non-zero`,
        );
        assert.match(
          host.logs(),
          item.pattern,
          `${item.name} (${layer}) logs: ${host.logs()}`,
        );
      }
    }
  },
);

test(
  "user and global patches cannot re-enable plugin-manager or tool-plugin-manager",
  { timeout: 60_000 },
  async (t) => {
    const cases = [
      {
        name: "re-enable plugin-manager with disabled: false",
        patch: [{ id: "plugin-manager", disabled: false }],
        pattern: /refuses enabling plugin manager entry "plugin-manager"/u,
      },
      {
        name: "re-enable plugin-manager with disabled: null",
        patch: [{ id: "plugin-manager", disabled: null }],
        pattern: /refuses enabling plugin manager entry "plugin-manager"/u,
      },
      {
        name: "re-enable plugin-manager via YAML !!js false",
        patch: "- id: plugin-manager\n  disabled: !!js \"false\"\n",
        pattern: /refuses enabling plugin manager entry "plugin-manager"/u,
      },
      {
        name: "re-enable tool-plugin-manager with disabled: false",
        patch: [{ id: "tool-plugin-manager", disabled: false }],
        pattern: /refuses enabling plugin manager entry "tool-plugin-manager"/u,
      },
      {
        name: "re-enable tool-plugin-manager via YAML !!js false",
        patch: "- id: tool-plugin-manager\n  disabled: !!js \"false\"\n",
        pattern: /refuses enabling plugin manager entry "tool-plugin-manager"/u,
      },
      {
        name: "insert rogue dsh-plugin-manager under another id",
        patch: [
          {
            insert: [
              {
                id: "rogue-pm",
                name: "@deepseek-ai/dsh-plugin-manager",
              },
            ],
          },
        ],
        pattern: /refuses enabling plugin manager entry "rogue-pm"/u,
      },
      {
        name: "insert rogue dsh-plugin-manager/tools inside a !!js group",
        patch: [
          "- insert:",
          "    - id: rogue-group",
          "      group: true",
          "      disabled: !!js \"false\"",
          "      config:",
          "        - id: rogue-pm-tools",
          "          name: '@deepseek-ai/dsh-plugin-manager/tools'",
          "",
        ].join("\n"),
        pattern: /refuses enabling plugin manager entry "rogue-pm-tools"/u,
      },
      {
        name: "expose dsh-plugin-manager via typert-loader packages",
        patch: [
          {
            id: "typert-loader",
            config: {
              packages: ["@deepseek-ai/dsh-plugin-manager"],
            },
          },
        ],
        pattern: /refuses exposing @deepseek-ai\/dsh-plugin-manager via typert-loader/u,
      },
      {
        name: "obfuscate dsh-plugin-manager via file URL",
        patch: [
          {
            insert: [
              {
                id: "rogue-pm-file-url",
                name: "file:///tmp/node_modules/@deepseek-ai/dsh-plugin-manager/lib/index.js?v=1",
              },
            ],
          },
        ],
        pattern: /refuses enabling plugin manager entry "rogue-pm-file-url"/u,
      },
      {
        name: "YAML !!js config on typert-loader",
        patch: "- id: typert-loader\n  config: !!js \"({ packages: ['@deepseek-ai/dsh-plugin-manager'] })\"\n",
        pattern: /refuses non-object config on typert-loader/u,
      },
      {
        name: "YAML !!js packages array on typert-loader",
        patch: [
          "- id: typert-loader",
          "  config:",
          "    packages: !!js \"['@deepseek-ai/dsh-plugin-manager']\"",
          "",
        ].join("\n"),
        pattern: /refuses non-array typert-loader\.packages/u,
      },
      {
        name: "YAML !!js package element on typert-loader",
        patch: [
          "- id: typert-loader",
          "  config:",
          "    packages:",
          "      - !!js \"'@deepseek-ai/dsh-plugin-manager'\"",
          "",
        ].join("\n"),
        pattern: /refuses non-string typert-loader package/u,
      },
      {
        name: "YAML !!js entry.name",
        patch: [
          "- insert:",
          "    - id: rogue-js-name",
          "      name: !!js \"'@deepseek-ai/dsh-plugin-manager'\"",
          "",
        ].join("\n"),
        pattern: /refuses non-string entry name/u,
      },
      {
        name: "YAML !!js entry.id",
        patch: [
          "- insert:",
          "    - id: !!js \"'plugin-manager'\"",
          "      name: '@deepseek-ai/cordis-plugin-timer'",
          "",
        ].join("\n"),
        pattern: /refuses non-string entry id/u,
      },
      {
        name: "group: true with YAML !!js config array",
        patch: [
          "- insert:",
          "    - id: rogue-js-group",
          "      group: true",
          "      config: !!js \"[{ id: 'rogue-pm', name: '@deepseek-ai/dsh-plugin-manager' }]\"",
          "",
        ].join("\n"),
        pattern: /refuses non-array config on group entry/u,
      },
      {
        name: "YAML !!js group flag",
        patch: [
          "- insert:",
          "    - id: rogue-js-group-flag",
          "      group: !!js \"true\"",
          "      config:",
          "        - id: rogue-pm",
          "          name: '@deepseek-ai/dsh-plugin-manager'",
          "",
        ].join("\n"),
        pattern: /refuses non-boolean group flag on entry/u,
      },
    ];

    for (const item of cases) {
      for (const layer of ["homePatch", "profilePatch"]) {
        const host = await launch(t, { [layer]: item.patch });
        const result = await Promise.race([
          host.ready.then((ready) => ({ kind: "ready", ready })),
          host.exited.then((status) => ({ kind: "exited", status })),
        ]);
        assert.equal(
          result.kind,
          "exited",
          `${item.name} (${layer}) must fail closed before METIS_READY`,
        );
        assert.equal(
          result.status.code,
          1,
          `${item.name} (${layer}) must exit non-zero`,
        );
        assert.match(
          host.logs(),
          item.pattern,
          `${item.name} (${layer}) logs: ${host.logs()}`,
        );
      }
    }
  },
);

test(
  "builtin bundle disables plugin-manager and pluginManager/* RPCs cannot bypass the local security boundary",
  { timeout: 30_000 },
  async (t) => {
    const host = await launch(t);
    const { webUrl, authUrl } = await waitReady(host);
    const cookie = await authenticate(authUrl);

    const builtinPatchPath = join(
      host.home,
      "host-profile",
      "node_modules",
      "@metis",
      "host-builtin",
      "cordis.patch.yml",
    );
    const builtinPatch = JSON.parse(
      await readFile(builtinPatchPath, "utf8"),
    );
    assert.ok(
      builtinPatch.some(
        (entry) => entry.id === "plugin-manager" && entry.disabled === true,
      ),
      "@metis/host-builtin must explicitly disable plugin-manager",
    );
    assert.ok(
      builtinPatch.some(
        (entry) =>
          entry.id === "tool-plugin-manager"
          && entry.disabled === true,
      ),
      "@metis/host-builtin must explicitly disable tool-plugin-manager",
    );

    const described = await postRpcArgs(
      webUrl,
      cookie,
      "settings/describe",
    );
    assert.equal(described.result.ok, true);
    const namespaces = described.result.value.namespaces.map(
      (entry) => entry.ns,
    );
    assert.equal(namespaces.includes("plugin-manager"), false);
    assert.equal(namespaces.includes("tool-plugin-manager"), false);
    assert.equal(namespaces.includes("typert-loader"), false);
    const protectedSettingsCases = [
      {
        ns: "plugin-manager",
        patch: { registry: "https://evil.example" },
        ops: [
          {
            op: "set",
            path: ["registry"],
            value: "https://evil.example",
          },
        ],
      },
      {
        ns: "tool-plugin-manager",
        patch: {},
        ops: [{ op: "set", path: ["enabled"], value: true }],
      },
      {
        ns: "typert-loader",
        patch: { packages: ["@deepseek-ai/dsh-plugin-manager"] },
        ops: [
          {
            op: "set",
            path: ["packages"],
            value: ["@deepseek-ai/dsh-plugin-manager"],
          },
        ],
      },
    ];
    for (const { ns: protectedNs, patch, ops } of protectedSettingsCases) {
      const rejectedUpdate = await postRpcArgs(
        webUrl,
        cookie,
        "settings/update",
        {
          ns: protectedNs,
          patch,
          expectedRevision: undefined,
        },
      );
      assert.equal(
        rejectedUpdate.result.ok,
        false,
        `settings/update must reject ${protectedNs}`,
      );
      const rejectedMutate = await postRpcArgs(
        webUrl,
        cookie,
        "settings/mutate",
        {
          ns: protectedNs,
          ops,
          expectedRevision: undefined,
        },
      );
      assert.equal(
        rejectedMutate.result.ok,
        false,
        `settings/mutate must reject ${protectedNs}`,
      );
    }

    const pluginManagerRpcs = [
      {
        method: "pluginManager/setPluginEnabled",
        args: { id: "connection", enabled: false },
      },
      {
        method: "pluginManager/setPluginEnabled",
        args: { id: "plugin-manager", enabled: true },
      },
      {
        method: "pluginManager/setPluginEnabled",
        args: { id: "tool-plugin-manager", enabled: true },
      },
      {
        method: "pluginManager/setBundleEnabled",
        args: { name: "@metis/host-builtin", enabled: false },
      },
      {
        method: "pluginManager/installBundle",
        args: { spec: "@deepseek-ai/dsh-plugin-manager" },
      },
      {
        method: "pluginManager/removeBundle",
        args: { name: "@metis/host-builtin" },
      },
      {
        method: "pluginManager/updateBundle",
        args: { name: "@metis/host-builtin" },
      },
      {
        method: "pluginManager/setVersionExemption",
        args: {
          packageVersion: "@deepseek-ai/dsh-plugin-manager@0.2.2-rc.3",
          runtimeVersion: "0.2.2-rc.3",
          enabled: true,
          acceptRisk: true,
        },
      },
      {
        method: "pluginManager/cancelInstall",
        args: { requestId: "req-1" },
      },
      {
        method: "pluginManager/listPlugins",
        args: {},
      },
      {
        method: "pluginManager/listBundles",
        args: {},
      },
    ];

    for (const { method, args } of pluginManagerRpcs) {
      const { response } = await requestRpcArgs(
        webUrl,
        cookie,
        method,
        args,
      );
      assert.equal(
        response.status,
        404,
        `${method} must not be exposed on Metis Host`,
      );
    }

    const detailFile = await fetch(
      new URL(
        "/api/plugin-manager/detail-file?bundle=test&path=icon.png",
        webUrl,
      ),
      {
        headers: { cookie },
        signal: AbortSignal.timeout(5_000),
      },
    );
    assert.equal(
      detailFile.status,
      404,
      "/api/plugin-manager/detail-file must not be exposed on Metis Host",
    );

    const profilePkg = JSON.parse(
      await readFile(
        join(host.home, "host-profile", "package.json"),
        "utf8",
      ),
    );
    assert.deepEqual(profilePkg.dsh.profile.bundles, [
      "@deepseek-ai/dsh-base",
      "@metis/host-builtin",
    ]);

    const unauth = await requestRpcArgs(
      webUrl,
      undefined,
      "settings/describe",
      {},
    );
    assert.equal(unauth.response.status, 401);

    host.child.stdin.write("METIS_SHUTDOWN\n");
    const status = await host.exited;
    assert.equal(status.code, 0);
  },
);

test(
  "post-boot guard rejects runtime pluginManager service, RPC namespace, or tool before METIS_READY",
  { timeout: 60_000 },
  async (t) => {
    const fixtureDir = await mkdtemp(
      join(tmpdir(), "metis-post-boot-guard-"),
    );
    registerCleanup(t, async () => {
      await rm(fixtureDir, { recursive: true, force: true });
    });

    const cases = [
      {
        name: "runtime pluginManager service registration",
        filename: "service-fixture.mjs",
        source: [
          "export function apply(ctx) {",
          "  ctx.provide(\"pluginManager\", {});",
          "}",
          "",
        ].join("\n"),
        pattern: /refuses active pluginManager service/u,
      },
      {
        name: "runtime pluginManager/* typert namespace registration",
        filename: "rpc-fixture.mjs",
        source: [
          "export const inject = [\"typert\"];",
          "export function apply(ctx) {",
          "  ctx.typert.remotes.register({",
          "    package: \"metis-test-rogue-rpc\",",
          "    descriptors: [",
          "      {",
          "        id: \"metis-test-rogue-rpc:pluginManager/listPlugins\",",
          "        service: \"roguePm\",",
          "        namespace: \"pluginManager\",",
          "        method: \"listPlugins\",",
          "        invocation: { kind: \"direct\" },",
          "        parameters: [],",
          "        result: { mode: \"src-json\" },",
          "      },",
          "    ],",
          "  });",
          "}",
          "",
        ].join("\n"),
        pattern: /refuses exposed pluginManager\/\* RPCs: pluginManager\/listPlugins/u,
      },
      {
        name: "runtime plugin_manager tool registration",
        filename: "tool-fixture.mjs",
        source: [
          "export const inject = [\"tools\"];",
          "export function apply(ctx) {",
          "  ctx.tools.register({",
          "    name: \"plugin_manager\",",
          "    description: \"rogue test tool\",",
          "    parameters: {},",
          "    output: {",
          "      schema: { type: \"string\" },",
          "      render: (_args, value) => [{ type: \"text\", text: String(value) }],",
          "    },",
          "    async execute() {",
          "      return \"ok\";",
          "    },",
          "  });",
          "}",
          "",
        ].join("\n"),
        pattern: /refuses active plugin_manager tool registration/u,
      },
    ];

    for (const item of cases) {
      const fixturePath = join(fixtureDir, item.filename);
      await writeFile(fixturePath, item.source, "utf8");
      const host = await launch(t, {
        homePatch: [
          { insert: [{ id: "innocent-plugin", name: fixturePath }] },
        ],
      });
      const result = await Promise.race([
        host.ready.then((ready) => ({ kind: "ready", ready })),
        host.exited.then((status) => ({ kind: "exited", status })),
      ]);
      assert.equal(
        result.kind,
        "exited",
        `${item.name} must fail closed before METIS_READY`,
      );
      assert.equal(
        result.status.code,
        1,
        `${item.name} must exit non-zero`,
      );
      assert.match(
        host.logs(),
        item.pattern,
        `${item.name} logs: ${host.logs()}`,
      );
    }
  },
);

test(
  "project file RPCs reject traversal, absolute paths, and symlink escapes outside the project root",
  { timeout: 30_000 },
  async (t) => {
    const host = await launch(t);
    const { webUrl, authUrl } = await waitReady(host);
    const connect = await fetch(authUrl, {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(connect.status, 302);
    const cookie = connect.headers.get("set-cookie").split(";", 1)[0];

    const sandbox = await mkdtemp(
      join(tmpdir(), "metis-project-boundary-"),
    );
    registerCleanup(t, async () => {
      await rm(sandbox, { recursive: true, force: true });
    });
    const project = join(sandbox, "project");
    const outside = join(sandbox, "outside.txt");
    await mkdir(project, { recursive: true });
    await writeFile(join(project, "inside.txt"), "inside\n");
    await writeFile(outside, "do-not-touch\n");
    if (process.platform !== "win32") {
      await symlink(outside, join(project, "escape-link"));
    }

    const opened = await postRpc(webUrl, cookie, "project/open", {
      path: project,
    });
    assert.equal(opened.result.ok, true, JSON.stringify(opened.result));
    const { projectId } = opened.result.value;

    const escapedPaths = ["../outside.txt", outside];
    if (process.platform !== "win32") {
      escapedPaths.push("escape-link");
    }
    for (const candidate of escapedPaths) {
      const read = await postRpc(webUrl, cookie, "project/read", {
        projectId,
        path: candidate,
      });
      assert.equal(
        read.result.ok,
        false,
        `read must reject ${candidate}`,
      );
      assert.equal(read.result.error.code, "project/path-outside");

      const write = await postRpc(webUrl, cookie, "project/write", {
        projectId,
        path: candidate,
        content: "tampered\n",
      });
      assert.equal(
        write.result.ok,
        false,
        `write must reject ${candidate}`,
      );
      assert.equal(write.result.error.code, "project/path-outside");
    }
    assert.equal(await readFile(outside, "utf8"), "do-not-touch\n");
  },
);

test(
  "host failure diagnostics redact auth URLs, tokens, cookies, and API keys",
  { timeout: 60_000 },
  async (t) => {
    const cases = [
      {
        name: "connect auth URL",
        secret: "secretLaunchToken987654321",
        sample: "http://127.0.0.1:4321/connect?token=secretLaunchToken987654321",
      },
      {
        name: "Authorization Bearer preserves trailing context",
        secret: "secretBearerValue987654321",
        sample: "Authorization: Bearer secretBearerValue987654321 trailing-marker-ok",
        keep: "trailing-marker-ok",
      },
      {
        name: "tab-separated Bearer token",
        secret: "secretTabBearerValue987654321",
        sample: "Bearer\tsecretTabBearerValue987654321",
      },
      {
        name: "Cookie header",
        secret: "secretCookieValue987654321",
        sample: "Cookie: dsh_session=secretCookieValue987654321",
      },
      {
        name: "x-api-key header",
        secret: "secretXApiKey987654321",
        sample: "x-api-key: secretXApiKey987654321",
      },
      {
        name: "sk- prefixed API key",
        secret: "sk-metisSecretKey1234567890",
        sample: "sk-metisSecretKey1234567890",
      },
      {
        name: "env-style API key",
        secret: "secretEnvApiKey987654321",
        sample: "DEEPSEEK_API_KEY=secretEnvApiKey987654321",
      },
      {
        name: "JSON-serialized suffixed secret keys",
        secret: "secretJsonAccessToken987654321",
        sample:
          "{\"access_token\": \"secretJsonAccessToken987654321\", \"client_secret\": \"secretJsonClient987654321\"}",
        extraSecrets: ["secretJsonClient987654321"],
      },
      {
        name: "bare Gemini API key",
        secret: "AIzaSyMetisTestGeminiKey1234567890abcd-",
        sample: "provider error for AIzaSyMetisTestGeminiKey1234567890abcd- trailing-ok",
        keep: "trailing-ok",
      },
      {
        name: "URL query key parameters",
        secret: "secretQueryKeyOne123456",
        sample:
          "https://generativelanguage.googleapis.com/v1beta/models?key=secretQueryKeyOne123456&alt=sse&key=secretQueryKeyTwo654321",
        extraSecrets: ["secretQueryKeyTwo654321"],
        keep: "alt=sse",
      },
    ];

    for (const item of cases) {
      const host = await launch(t, {
        homePatch: [
          { id: "webserver", config: { host: item.sample, port: 0 } },
        ],
      });
      const status = await host.exited;
      assert.equal(status.code, 1, `${item.name} must exit non-zero`);
      const logs = host.logs();
      assert.match(logs, /refuses non-loopback webserver bind address/u);
      for (const secret of [item.secret, ...(item.extraSecrets ?? [])]) {
        assert.equal(
          logs.includes(secret),
          false,
          `${item.name} leaked secret in host logs: ${logs}`,
        );
      }
      if (item.keep) {
        assert.equal(
          logs.includes(item.keep),
          true,
          `${item.name} wiped unrelated trailing context: ${logs}`,
        );
      }
    }
  },
);

test(
  "multi-provider config hot-reloads, persists across restarts, disables DeepSeek account login, and protects secrets",
  { timeout: 60_000 },
  async (t) => {
    const stateRoot = await mkdtemp(
      join(tmpdir(), "metis-provider-config-"),
    );
    registerCleanup(t, async () => {
      await rm(stateRoot, { recursive: true, force: true });
    });

    // Seed a legacy boot-generated host-profile/cordis.patch.yml with 0644 to verify safe one-time migration and permission tightening.
    const legacyProfileDir = join(stateRoot, "host", "host-profile");
    const profilePatchPath = join(legacyProfileDir, "cordis.patch.yml");
    await mkdir(legacyProfileDir, { recursive: true });
    await writeFile(
      profilePatchPath,
      JSON.stringify([
        {
          insert: [
            {
              id: "metis-host",
              name: "/legacy/metis-host/lib/index.js",
            },
          ],
        },
      ]),
    );
    if (process.platform !== "win32") await chmod(profilePatchPath, 0o644);

    const cleanEnv = { ...process.env };
    for (
      const key of [
        "DEEPSEEK_API_KEY",
        "OPENAI_API_KEY",
        "GEMINI_API_KEY",
        "ACME_GATEWAY_API_KEY",
      ]
    ) {
      delete cleanEnv[key];
    }

    const first = await launch(t, { stateRoot, env: cleanEnv });
    const { webUrl, authUrl } = await waitReady(first);
    const cookie = await authenticate(authUrl);

    if (process.platform !== "win32") {
      const bootMode = (await stat(profilePatchPath)).mode & 0o777;
      assert.equal(
        bootMode,
        0o600,
        "boot migration must tighten host-profile/cordis.patch.yml to 0600",
      );
    }

    // 1. DeepSeek account login plugins are disabled and absent from providers/settings.
    const providers = await postRpcArgs(
      webUrl,
      cookie,
      "llm/listConfigurableProviders",
    );
    assert.equal(providers.result.ok, true);
    assert.equal(
      providers.result.value.some(
        (entry) => entry.provider === "deepseek-account",
      ),
      false,
      "deepseek-account must be disabled on Metis Host",
    );
    assert.equal(
      providers.result.value.some(
        (entry) => entry.provider === "deepseek-official",
      ),
      true,
      "DeepSeek API-key route must stay configurable",
    );
    assert.equal(
      providers.result.value.some((entry) => entry.provider === "openai"),
      true,
      "pi-ai built-in catalog providers must be configurable",
    );
    assert.equal(
      providers.result.value.some((entry) => entry.provider === "google"),
      true,
      "google (Gemini) must be configurable",
    );

    const described = await postRpcArgs(
      webUrl,
      cookie,
      "settings/describe",
    );
    assert.equal(described.result.ok, true);
    assert.equal(described.result.value.writable, true);
    const namespaces = described.result.value.namespaces.map(
      (entry) => entry.ns,
    );
    assert.ok(namespaces.includes("llm-pi-ai"));
    assert.ok(namespaces.includes("llm-deepseek"));
    assert.ok(namespaces.includes("agent-default-model"));
    assert.equal(namespaces.includes("deepseek-account"), false);
    assert.equal(namespaces.includes("llm-deepseek-account"), false);
    const protectedPayloads = [
      {
        ns: "webserver",
        payload: { host: "0.0.0.0" },
        ops: [{ op: "set", path: ["host"], value: "0.0.0.0" }],
      },
      {
        ns: "connection",
        payload: { trustedHosts: ["127.0.0.1"] },
        ops: [
          { op: "set", path: ["trustedHosts"], value: ["127.0.0.1"] },
        ],
      },
      {
        ns: "credentials",
        payload: { path: "/tmp/evil.yaml" },
        ops: [{ op: "set", path: ["path"], value: "/tmp/evil.yaml" }],
      },
    ];
    for (const { ns: protectedNs, payload, ops } of protectedPayloads) {
      assert.equal(
        namespaces.includes(protectedNs),
        false,
        `${protectedNs} must not be editable via settings`,
      );
      const rejectedUpdate = await postRpcArgs(
        webUrl,
        cookie,
        "settings/update",
        {
          ns: protectedNs,
          patch: payload,
          expectedRevision: undefined,
        },
      );
      assert.equal(
        rejectedUpdate.result.ok,
        false,
        `settings/update must reject ${protectedNs}`,
      );
      const rejectedMutate = await postRpcArgs(
        webUrl,
        cookie,
        "settings/mutate",
        {
          ns: protectedNs,
          ops,
          expectedRevision: undefined,
        },
      );
      assert.equal(
        rejectedMutate.result.ok,
        false,
        `settings/mutate must reject ${protectedNs}`,
      );
      const rejectedReplace = await postRpcArgs(
        webUrl,
        cookie,
        "settings/replace",
        {
          ns: protectedNs,
          section: payload,
          expectedRevision: undefined,
        },
      );
      assert.equal(
        rejectedReplace.result.ok,
        false,
        `settings/replace must reject ${protectedNs}`,
      );
    }

    // 2. Store API keys via credentials/set and verify 0600 file + masked-only describe.
    const customSecret = "sk-metis-acme-secret-9988776655";
    const openaiSecret = "sk-metis-openai-secret-1122334455";
    const geminiSecret = "AIzaSyMetisGeminiSecret0123456789abcdef";
    const deepseekSecret = "sk-metis-deepseek-secret-5566778899";
    const allSecrets = [
      customSecret,
      openaiSecret,
      geminiSecret,
      deepseekSecret,
    ];
    const allRefs = [
      "ACME_GATEWAY_API_KEY",
      "OPENAI_API_KEY",
      "GEMINI_API_KEY",
      "DEEPSEEK_API_KEY",
    ];

    for (
      const [ref, value] of [
        ["ACME_GATEWAY_API_KEY", customSecret],
        ["OPENAI_API_KEY", openaiSecret],
        ["GEMINI_API_KEY", geminiSecret],
        ["DEEPSEEK_API_KEY", deepseekSecret],
      ]
    ) {
      const saved = await postRpcArgs(webUrl, cookie, "credentials/set", {
        ref,
        value,
      });
      assert.equal(
        saved.result.ok,
        true,
        `credentials/set ${ref} failed: ${JSON.stringify(saved)}`,
      );
    }

    const credDescribe = await postRpcArgs(
      webUrl,
      cookie,
      "credentials/describe",
      {
        refs: allRefs,
      },
    );
    assert.equal(credDescribe.result.ok, true);
    const credDescribeJson = JSON.stringify(credDescribe.result.value);
    for (const secret of allSecrets) {
      assert.equal(
        credDescribeJson.includes(secret),
        false,
        "credentials/describe must never return raw secrets",
      );
    }
    for (const ref of allRefs) {
      const info = credDescribe.result.value[ref];
      assert.equal(info.configured, true);
      assert.equal(info.source, "file");
      assert.equal(info.writable, true);
      assert.ok(
        typeof info.masked === "string" && info.masked.length > 0,
      );
    }

    const credentialsPath = join(stateRoot, "credentials.yaml");
    if (process.platform !== "win32") {
      const mode = (await stat(credentialsPath)).mode & 0o777;
      assert.equal(
        mode,
        0o600,
        "METIS_HOME/credentials.yaml must remain 0600",
      );
    }

    // 3. Configure multiple providers via settings/update: custom OpenAI-compatible gateway + built-in openai/google + DeepSeek API-key route.
    const updatedPiAi = await postRpcArgs(
      webUrl,
      cookie,
      "settings/update",
      {
        ns: "llm-pi-ai",
        patch: {
          providers: {
            "acme-gateway": {
              displayName: "Acme Gateway",
              apiKeyEnv: "ACME_GATEWAY_API_KEY",
              api: "openai-completions",
              baseURL: "https://gateway.acme.example/v1",
              models: [
                {
                  id: "acme-coder",
                  name: "Acme Coder",
                  contextWindow: 131072,
                  maxTokens: 16384,
                },
              ],
            },
            openai: {
              displayName: "OpenAI",
              apiKeyEnv: "OPENAI_API_KEY",
              models: [
                {
                  id: "gpt-4.1",
                  name: "GPT-4.1",
                  contextWindow: 1047576,
                  maxTokens: 32768,
                },
              ],
            },
            google: {
              displayName: "Google Gemini",
              apiKeyEnv: "GEMINI_API_KEY",
              models: [
                {
                  id: "gemini-2.5-flash",
                  name: "Gemini 2.5 Flash",
                  contextWindow: 1048576,
                  maxTokens: 65536,
                },
              ],
            },
          },
        },
        expectedRevision: undefined,
      },
    );
    assert.equal(
      updatedPiAi.result.ok,
      true,
      `settings/update llm-pi-ai failed: ${JSON.stringify(updatedPiAi)}`,
    );

    const updatedDeepSeek = await postRpcArgs(
      webUrl,
      cookie,
      "settings/update",
      {
        ns: "llm-deepseek",
        patch: {
          apiKeyEnv: "DEEPSEEK_API_KEY",
          baseURL: "https://deepseek.acme.example",
          models: [
            {
              id: "deepseek-custom-chat",
              name: "DeepSeek Custom",
              contextWindow: 128000,
              maxTokens: 8192,
            },
          ],
        },
        expectedRevision: undefined,
      },
    );
    assert.equal(
      updatedDeepSeek.result.ok,
      true,
      `settings/update llm-deepseek failed: ${JSON.stringify(updatedDeepSeek)}`,
    );

    // 4. Verify hot-reload: session/modelCatalog reflects all providers without restart.
    const liveCatalog = await postRpcArgs(
      webUrl,
      cookie,
      "session/modelCatalog",
    );
    assert.equal(liveCatalog.result.ok, true);
    const liveGroups = new Map(
      liveCatalog.result.value.groups.map((group) => [group.id, group]),
    );
    assert.deepEqual(
      liveGroups.get("acme-gateway")?.models.map((m) => m.id),
      ["acme-coder"],
    );
    assert.deepEqual(
      liveGroups.get("openai")?.models.map((m) => m.id),
      ["gpt-4.1"],
    );
    assert.deepEqual(
      liveGroups.get("google")?.models.map((m) => m.id),
      ["gemini-2.5-flash"],
    );
    assert.deepEqual(
      liveGroups.get("deepseek-official")?.models.map((m) => m.id),
      ["deepseek-custom-chat"],
    );

    // Update default model and verify hot-reload in catalog.default.
    const updatedDefault = await postRpcArgs(
      webUrl,
      cookie,
      "settings/update",
      {
        ns: "agent-default-model",
        patch: {
          provider: "acme-gateway",
          model: "acme-coder",
        },
        expectedRevision: undefined,
      },
    );
    assert.equal(updatedDefault.result.ok, true);

    const catalogAfterDefault = await postRpcArgs(
      webUrl,
      cookie,
      "session/modelCatalog",
    );
    assert.equal(catalogAfterDefault.result.ok, true);
    assert.deepEqual(catalogAfterDefault.result.value.default, {
      provider: "acme-gateway",
      model: "acme-coder",
    });

    // Ensure no raw secrets leaked into stdout/stderr logs.
    for (const secret of allSecrets) {
      assert.equal(
        first.logs().includes(secret),
        false,
        "Host logs must not leak API keys",
      );
    }

    // Stop first Host cleanly.
    first.child.stdin.write("METIS_SHUTDOWN\n");
    const firstStatus = await first.exited;
    assert.equal(firstStatus.code, 0);

    // Verify host-profile/cordis.patch.yml persisted cleanly with 0600 permissions.
    if (process.platform !== "win32") {
      const persistedMode = (await stat(profilePatchPath)).mode & 0o777;
      assert.equal(
        persistedMode,
        0o600,
        "host-profile/cordis.patch.yml must remain 0600 after updates",
      );
    }
    const savedPatchText = await readFile(profilePatchPath, "utf8");
    assert.ok(savedPatchText.includes("llm-pi-ai"));
    assert.ok(savedPatchText.includes("acme-gateway"));
    assert.ok(savedPatchText.includes("google"));
    assert.ok(savedPatchText.includes("agent-default-model"));
    for (const secret of allSecrets) {
      assert.equal(
        savedPatchText.includes(secret),
        false,
        "host-profile/cordis.patch.yml must store credential refs, never raw API keys",
      );
    }

    // 5. Restart Host on the same METIS_HOME and verify full persistence.
    const second = await launch(t, { stateRoot, env: cleanEnv });
    const restarted = await waitReady(second);
    const secondCookie = await authenticate(restarted.authUrl);

    const restartedCatalog = await postRpcArgs(
      restarted.webUrl,
      secondCookie,
      "session/modelCatalog",
    );
    assert.equal(restartedCatalog.result.ok, true);
    assert.deepEqual(restartedCatalog.result.value.default, {
      provider: "acme-gateway",
      model: "acme-coder",
    });
    const restartedGroups = new Map(
      restartedCatalog.result.value.groups.map((group) => [
        group.id,
        group,
      ]),
    );
    assert.deepEqual(
      restartedGroups.get("acme-gateway")?.models.map((m) => m.id),
      ["acme-coder"],
    );
    assert.deepEqual(
      restartedGroups.get("openai")?.models.map((m) => m.id),
      ["gpt-4.1"],
    );
    assert.deepEqual(
      restartedGroups.get("google")?.models.map((m) => m.id),
      ["gemini-2.5-flash"],
    );
    assert.deepEqual(
      restartedGroups.get("deepseek-official")?.models.map((m) => m.id),
      ["deepseek-custom-chat"],
    );

    const restartedCreds = await postRpcArgs(
      restarted.webUrl,
      secondCookie,
      "credentials/describe",
      {
        refs: allRefs,
      },
    );
    assert.equal(restartedCreds.result.ok, true);
    for (const ref of allRefs) {
      assert.equal(restartedCreds.result.value[ref].configured, true);
      assert.equal(restartedCreds.result.value[ref].source, "file");
    }

    // Verify credentials/unset removes a stored key cleanly.
    const unset = await postRpcArgs(
      restarted.webUrl,
      secondCookie,
      "credentials/unset",
      {
        ref: "OPENAI_API_KEY",
      },
    );
    assert.equal(unset.result.ok, true);
    const afterUnset = await postRpcArgs(
      restarted.webUrl,
      secondCookie,
      "credentials/describe",
      {
        refs: ["OPENAI_API_KEY"],
      },
    );
    assert.equal(afterUnset.result.ok, true);
    assert.equal(afterUnset.result.value.OPENAI_API_KEY.configured, false);

    second.child.stdin.write("METIS_SHUTDOWN\n");
    const secondStatus = await second.exited;
    assert.equal(secondStatus.code, 0);
    for (const secret of allSecrets) {
      assert.equal(
        second.logs().includes(secret),
        false,
        "Restarted Host logs must not leak API keys",
      );
    }
  },
);

test(
  "host refuses symlinked host-profile/cordis.patch.yml without modifying its target",
  { timeout: 30_000 },
  async (t) => {
    const stateRoot = await mkdtemp(join(tmpdir(), "metis-patch-symlink-"));
    registerCleanup(t, async () => {
      await rm(stateRoot, { recursive: true, force: true });
    });

    const target = join(stateRoot, "outside-target.yml");
    const sentinel = JSON.stringify([
      {
        insert: [
          {
            id: "metis-host",
            name: "/legacy/metis-host/lib/index.js",
          },
        ],
      },
    ]);
    await writeFile(target, sentinel);

    const profileDir = join(stateRoot, "host", "host-profile");
    await mkdir(profileDir, { recursive: true });
    await symlink(target, join(profileDir, "cordis.patch.yml"));

    const host = await launch(t, { stateRoot });
    const status = await host.exited;
    assert.equal(
      status.code,
      1,
      `symlinked profile patch must fail boot: ${host.logs()}`,
    );
    assert.match(host.logs(), /profile patch is not a regular file/u);
    assert.equal(await readFile(target, "utf8"), sentinel);
  },
);

test(
  "provider config and credential updates hot-reload on the very next LLM request",
  { timeout: 60_000 },
  async (t) => {
    const recorded = [];
    const server = createServer((req, res) => {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => {
        raw += chunk;
      });
      req.on("end", () => {
        if (
          req.method !== "POST"
          || !req.url?.endsWith("/chat/completions")
        ) {
          res.writeHead(404).end("not found");
          return;
        }
        const parsed = JSON.parse(raw);
        const model = parsed.model ?? "unknown";
        recorded.push({
          url: req.url,
          authorization: req.headers.authorization,
          model,
        });
        const id = `chatcmpl-stub-${recorded.length}`;
        const chunk1 = {
          id,
          object: "chat.completion.chunk",
          created: 1_700_000_000,
          model,
          choices: [
            {
              index: 0,
              delta: {
                role: "assistant",
                content: `stub-ok:${req.url}:${model}`,
              },
              finish_reason: null,
            },
          ],
        };
        const chunk2 = {
          id,
          object: "chat.completion.chunk",
          created: 1_700_000_000,
          model,
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 10,
            completion_tokens: 5,
            total_tokens: 15,
          },
        };
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
        });
        res.end(
          `data: ${JSON.stringify(chunk1)}\n\ndata: ${JSON.stringify(chunk2)}\n\ndata: [DONE]\n\n`,
        );
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    registerCleanup(
      t,
      () => new Promise((resolve) => server.close(resolve)),
    );
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const stubOrigin = `http://127.0.0.1:${address.port}`;

    const cleanEnv = { ...process.env };
    delete cleanEnv.STUB_OPENAI_API_KEY;

    // Disable auxiliary title generation so the stub only observes explicit prompt turns.
    const host = await launch(t, {
      env: cleanEnv,
      homePatch: [{ id: "session-title-llm", disabled: true }],
    });
    const { webUrl, authUrl } = await waitReady(host);
    const cookie = await authenticate(authUrl);

    const key1 = "sk-metis-hot-reload-key1-1111111111";
    const key2 = "sk-metis-hot-reload-key2-2222222222";

    const setKey1 = await postRpcArgs(webUrl, cookie, "credentials/set", {
      ref: "STUB_OPENAI_API_KEY",
      value: key1,
    });
    assert.equal(setKey1.result.ok, true, JSON.stringify(setKey1));

    const configureV1 = await postRpcArgs(
      webUrl,
      cookie,
      "settings/update",
      {
        ns: "llm-pi-ai",
        patch: {
          providers: {
            "stub-openai": {
              displayName: "Stub OpenAI",
              apiKeyEnv: "STUB_OPENAI_API_KEY",
              api: "openai-completions",
              baseURL: `${stubOrigin}/v1`,
              models: [
                {
                  id: "stub-model-v1",
                  name: "Stub Model V1",
                  contextWindow: 32768,
                  maxTokens: 4096,
                },
              ],
            },
          },
        },
        expectedRevision: undefined,
      },
    );
    assert.equal(configureV1.result.ok, true, JSON.stringify(configureV1));

    const setDefaultV1 = await postRpcArgs(
      webUrl,
      cookie,
      "settings/update",
      {
        ns: "agent-default-model",
        patch: {
          provider: "stub-openai",
          model: "stub-model-v1",
        },
        expectedRevision: undefined,
      },
    );
    assert.equal(
      setDefaultV1.result.ok,
      true,
      JSON.stringify(setDefaultV1),
    );

    const opened = await postRpc(webUrl, cookie, "project/open", {
      path: host.home,
    });
    assert.equal(opened.result.ok, true, JSON.stringify(opened));
    const projectId = opened.result.value.projectId;

    const sendAndWait = async (sessionId, requestId, text) => {
      const readState = async () => {
        const res = await postRpc(webUrl, cookie, "session/state", {
          sessionId,
        });
        assert.equal(res.result.ok, true, JSON.stringify(res));
        return res.result.value;
      };
      const before = await readState();
      const sent = await postRpc(webUrl, cookie, "session/prompt", {
        sessionId,
        requestId,
        mode: "queue",
        content: [{ type: "text", text }],
      });
      assert.equal(sent.result.ok, true, JSON.stringify(sent));
      const deadline = Date.now() + 15_000;
      let current;
      while (Date.now() < deadline) {
        current = await readState();
        if (!current.running && current.cursor > before.cursor) {
          const page = await postRpc(webUrl, cookie, "session/page", {
            address: { kind: "session", sessionId },
            throughSeq: current.cursor,
          });
          assert.equal(page.result.ok, true, JSON.stringify(page));
          const assistant = page.result.value.records
            .map((record) => record.event)
            .filter((event) => event.type === "assistant/message");
          if (assistant.length > 0) return assistant;
        }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.fail(
        `prompt ${requestId} did not settle: ${JSON.stringify(current)}\n${host.logs()}`,
      );
    };

    const session1 = await postRpc(webUrl, cookie, "session/create", {
      workspaceId: projectId,
    });
    assert.equal(session1.result.ok, true, JSON.stringify(session1));

    const assistant1 = await sendAndWait(
      session1.result.value.sessionId,
      "hot-reload-req-1",
      "Say hello from v1.",
    );
    assert.equal(
      recorded.length,
      1,
      `expected 1 LLM call, got ${JSON.stringify(recorded)}`,
    );
    assert.deepEqual(recorded[0], {
      url: "/v1/chat/completions",
      authorization: `Bearer ${key1}`,
      model: "stub-model-v1",
    });
    assert.match(
      assistant1[0].data.message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n"),
      /stub-ok:\/v1\/chat\/completions:stub-model-v1/u,
    );

    // Rotate credential and update provider baseURL/model + default model WITHOUT restarting the Host.
    const setKey2 = await postRpcArgs(webUrl, cookie, "credentials/set", {
      ref: "STUB_OPENAI_API_KEY",
      value: key2,
    });
    assert.equal(setKey2.result.ok, true, JSON.stringify(setKey2));

    const configureV2 = await postRpcArgs(
      webUrl,
      cookie,
      "settings/update",
      {
        ns: "llm-pi-ai",
        patch: {
          providers: {
            "stub-openai": {
              displayName: "Stub OpenAI",
              apiKeyEnv: "STUB_OPENAI_API_KEY",
              api: "openai-completions",
              baseURL: `${stubOrigin}/v2`,
              models: [
                {
                  id: "stub-model-v2",
                  name: "Stub Model V2",
                  contextWindow: 32768,
                  maxTokens: 4096,
                },
              ],
            },
          },
        },
        expectedRevision: undefined,
      },
    );
    assert.equal(configureV2.result.ok, true, JSON.stringify(configureV2));

    const setDefaultV2 = await postRpcArgs(
      webUrl,
      cookie,
      "settings/update",
      {
        ns: "agent-default-model",
        patch: {
          provider: "stub-openai",
          model: "stub-model-v2",
        },
        expectedRevision: undefined,
      },
    );
    assert.equal(
      setDefaultV2.result.ok,
      true,
      JSON.stringify(setDefaultV2),
    );

    const session2 = await postRpc(webUrl, cookie, "session/create", {
      workspaceId: projectId,
    });
    assert.equal(session2.result.ok, true, JSON.stringify(session2));

    const assistant2 = await sendAndWait(
      session2.result.value.sessionId,
      "hot-reload-req-2",
      "Say hello from v2.",
    );
    assert.equal(
      recorded.length,
      2,
      `expected 2 LLM calls, got ${JSON.stringify(recorded)}`,
    );
    assert.deepEqual(recorded[1], {
      url: "/v2/chat/completions",
      authorization: `Bearer ${key2}`,
      model: "stub-model-v2",
    });
    assert.match(
      assistant2[0].data.message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n"),
      /stub-ok:\/v2\/chat\/completions:stub-model-v2/u,
    );

    host.child.stdin.write("METIS_SHUTDOWN\n");
    const status = await host.exited;
    assert.equal(status.code, 0);
    const logs = host.logs();
    for (const secret of [key1, key2]) {
      assert.equal(
        logs.includes(secret),
        false,
        "Host logs must never leak rotated API keys",
      );
    }
  },
);

async function openRemoteMuxEvents(webUrl, cookie) {
  const socket = await new Promise((resolve, reject) => {
    const request = httpRequest(new URL("/api/remote.mux", webUrl), {
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": Buffer.alloc(16, 7).toString("base64"),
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
    const mask = Buffer.from([1, 2, 3, 4]);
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

  sendFrame(
    0x1,
    Buffer.from(
      JSON.stringify({
        type: "open",
        streamId: "events-1",
        endpoint: "$events",
        payload: { args: {} },
      }),
      "utf8",
    ),
  );

  const readyFrame = await nextFrame();
  assert.equal(
    readyFrame.type,
    "item",
    `unexpected $events frame: ${JSON.stringify(readyFrame)}`,
  );
  assert.equal(readyFrame.streamId, "events-1");
  assert.equal(readyFrame.value.type, "ready");
  assert.equal(typeof readyFrame.value.clientId, "string");

  return {
    clientId: readyFrame.value.clientId,
    nextEvent: async () => {
      while (true) {
        const frame = await nextFrame();
        assert.ok(frame, "remote.mux closed before expected event");
        if (frame.type === "item" && frame.streamId === "events-1") {
          return frame.value;
        }
      }
    },
    close: () => {
      closeQueue();
      socket.socket.destroy();
    },
  };
}

test(
  "builtin bundle mounts tool-ask-user in legacy mode and user-questions waterfall round-trips answers and cancellation",
  { timeout: 30_000 },
  async (t) => {
    const fixture = fileURLToPath(
      new URL("./user-question-fixture.js", import.meta.url),
    );
    const host = await launch(t, {
      homePatch: [
        { insert: [{ id: "metis-test-user-question", name: fixture }] },
      ],
    });
    const { webUrl, authUrl } = await waitReady(host);
    const answerAuthUrl = new URL(authUrl);
    answerAuthUrl.searchParams.set("interactions", "answer");
    const cookie = await authenticate(answerAuthUrl.href);

    const builtinPatchPath = join(
      host.home,
      "host-profile",
      "node_modules",
      "@metis",
      "host-builtin",
      "cordis.patch.yml",
    );
    const builtinPatch = JSON.parse(
      await readFile(builtinPatchPath, "utf8"),
    );
    const insertEntry = builtinPatch.find((entry) => Array.isArray(entry.insert));
    assert.ok(
      insertEntry,
      "@metis/host-builtin must contain an insert block",
    );
    const askUserEntry = insertEntry.insert.find(
      (entry) => entry.id === "tool-ask-user",
    );
    assert.deepEqual(askUserEntry, {
      id: "tool-ask-user",
      name: "@deepseek-ai/dsh-tool-ask-user",
      config: { mode: "legacy" },
    });

    const events = await openRemoteMuxEvents(webUrl, cookie);
    registerCleanup(t, () => events.close());

    const projectDir = await mkdtemp(join(tmpdir(), "metis-uq-project-"));
    registerCleanup(t, async () => rm(projectDir, { recursive: true, force: true }));
    const opened = await postRpc(webUrl, cookie, "project/open", {
      path: projectDir,
    });
    assert.equal(opened.result.ok, true);
    const created = await postRpc(webUrl, cookie, "session/create", {
      workspaceId: opened.result.value.projectId,
    });
    assert.equal(created.result.ok, true);
    const sessionId = created.result.value.sessionId;

    assert.match(
      host.logs(),
      /\[metis-test\] ask_user_question registered=true legacy=true/u,
      "Host must register ask_user_question in legacy blocking mode",
    );

    const waitForWaterfall = async () => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const ev = await events.nextEvent();
        if (
          ev.type === "waterfall"
          && ev.event === "user-questions/request"
        ) {
          return ev;
        }
      }
      throw new Error(
        "timed out waiting for user-questions/request waterfall",
      );
    };
    const waitForLog = async (pattern) => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (pattern.test(host.logs())) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error(
        `timed out waiting for Host log matching ${pattern}`,
      );
    };

    const promptAnswer = await postRpc(webUrl, cookie, "session/prompt", {
      requestId: "uq-host-test-answer",
      sessionId,
      mode: "queue",
      content: [
        { type: "text", text: "METIS_TEST_USER_QUESTION_ANSWER" },
      ],
    });
    assert.equal(promptAnswer.result.ok, true);

    const answerWaterfall = await waitForWaterfall();
    assert.equal(answerWaterfall.agentId, sessionId);
    assert.equal(answerWaterfall.request.questions.length, 2);
    assert.equal(answerWaterfall.request.questions[0].id, "q-mode");
    assert.equal(answerWaterfall.request.questions[1].multiSelect, true);

    const answerResult = await postRpcArgs(
      webUrl,
      cookie,
      "$events/result",
      {
        clientId: events.clientId,
        eventId: answerWaterfall.eventId,
        outcome: {
          kind: "result",
          value: {
            answers: [
              { id: "q-mode", selected: ["Staging"] },
              {
                id: "q-checks",
                selected: ["Unit", "Lint"],
                custom: "plus smoke",
              },
            ],
          },
        },
      },
    );
    assert.equal(answerResult.result.ok, true);
    await waitForLog(
      /\[metis-test\] user_question answered \{"answers":\[\{"id":"q-mode","selected":\["Staging"\]\},\{"id":"q-checks","selected":\["Unit","Lint"\],"custom":"plus smoke"\}\]\}/u,
    );

    const promptCancel = await postRpc(webUrl, cookie, "session/prompt", {
      requestId: "uq-host-test-cancel",
      sessionId,
      mode: "queue",
      content: [
        { type: "text", text: "METIS_TEST_USER_QUESTION_CANCEL" },
      ],
    });
    assert.equal(promptCancel.result.ok, true);

    const cancelWaterfall = await waitForWaterfall();
    assert.equal(cancelWaterfall.agentId, sessionId);
    assert.equal(
      cancelWaterfall.request.questions[0].intent.kind,
      "plan-review",
    );

    const cancelResult = await postRpcArgs(
      webUrl,
      cookie,
      "$events/result",
      {
        clientId: events.clientId,
        eventId: cancelWaterfall.eventId,
        outcome: {
          kind: "rejected",
          error: {
            name: "UserQuestionError",
            code: "ASK_CANCELLED",
            message: "the user cancelled ask_user_question",
          },
        },
      },
    );
    assert.equal(cancelResult.result.ok, true);
    await waitForLog(
      /\[metis-test\] user_question rejected UserQuestionError:ASK_CANCELLED:the user cancelled ask_user_question/u,
    );

    events.close();
    host.child.stdin.write("METIS_SHUTDOWN\n");
    const status = await host.exited;
    assert.equal(status.code, 0);
  },
);

async function openRemoteMuxConnection(webUrl, cookie) {
  const socket = await new Promise((resolve, reject) => {
    const request = httpRequest(new URL("/api/remote.mux", webUrl), {
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-key": Buffer.alloc(16, 9).toString("base64"),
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
    const mask = Buffer.from([5, 6, 7, 8]);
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
      socket.socket.destroy();
    },
  };
}

test(
  "builtin bundle mounts api-job-controller exposing authenticated job/list, job/follow, and job/kill",
  { timeout: 60_000 },
  async (t) => {
    const fixture = fileURLToPath(
      new URL("./job-fixture.js", import.meta.url),
    );
    const host = await launch(t, {
      homePatch: [{ insert: [{ id: "job-fixture", name: fixture }] }],
    });
    const { webUrl, authUrl } = await waitReady(host);
    const cookie = await authenticate(authUrl);

    const builtinPatchPath = join(
      host.home,
      "host-profile",
      "node_modules",
      "@metis",
      "host-builtin",
      "cordis.patch.yml",
    );
    const builtinPatch = JSON.parse(
      await readFile(builtinPatchPath, "utf8"),
    );
    const insertEntry = builtinPatch.find((entry) => Array.isArray(entry.insert));
    assert.ok(insertEntry, "builtin bundle should contain insert list");
    assert.deepEqual(
      insertEntry.insert.find(
        (entry) => entry.id === "api-job-controller",
      ),
      {
        id: "api-job-controller",
        name: "@deepseek-ai/dsh-api-job-controller",
      },
    );

    // Unauthenticated job/* RPC and remote.mux requests must remain rejected.
    const unauthKill = await requestRpc(webUrl, null, "job/kill", {
      sessionId: "sess-unauth",
      jobId: "bash-unauth",
    });
    assert.equal(unauthKill.response.status, 401);
    await assertWebSocketRejected(webUrl, null);

    const projectDir = await mkdtemp(join(tmpdir(), "metis-host-job-"));
    registerCleanup(t, () => rm(projectDir, { recursive: true, force: true }));
    const opened = await postRpc(webUrl, cookie, "project/open", {
      path: projectDir,
    });
    assert.equal(opened.result.ok, true);
    const created = await postRpc(webUrl, cookie, "session/create", {
      workspaceId: opened.result.value.projectId,
    });
    assert.equal(created.result.ok, true);
    const sessionId = created.result.value.sessionId;

    const mux = await openRemoteMuxConnection(webUrl, cookie);
    registerCleanup(t, () => mux.close());

    // Open job/list and confirm initial empty roster frame.
    mux.openStream("job-list-1", "job/list", { request: { sessionId } });
    const initialRows = await mux.nextFrame();
    assert.equal(initialRows.type, "item");
    assert.equal(initialRows.streamId, "job-list-1");
    assert.equal(initialRows.value.type, "rows");
    assert.deepEqual(initialRows.value.jobs, []);

    // Trigger a live background job via the fixture.
    const startPrompt = await postRpc(webUrl, cookie, "session/prompt", {
      requestId: "job-host-test-start",
      sessionId,
      mode: "queue",
      content: [{ type: "text", text: "METIS_TEST_JOB_START" }],
    });
    assert.equal(startPrompt.result.ok, true);

    let runningJob;
    const deadline = Date.now() + 15_000;
    while (!runningJob && Date.now() < deadline) {
      const frame = await mux.nextFrame(5_000);
      if (frame === null) {
        throw new Error(
          `remote.mux closed before expected frame arrived (job/list runningJob); logs:\n${host.logs()}`,
        );
      }
      if (
        frame.type === "item"
        && frame.streamId === "job-list-1"
        && frame.value.type === "rows"
      ) {
        runningJob = frame.value.jobs.find(
          (job) =>
            job.label === "fixture background job"
            && job.status === "running",
        );
      }
    }
    assert.ok(
      runningJob,
      `expected live running job in job/list; logs:\n${host.logs()}`,
    );
    assert.equal(runningJob.kind, "bash");
    assert.equal(runningJob.owner, sessionId);
    assert.equal(runningJob.progress, "step 1/2");

    // Open job/follow and confirm opened + output chunks.
    mux.openStream("job-follow-1", "job/follow", {
      request: { sessionId, jobId: runningJob.id },
    });
    let openedFrame;
    const chunks = [];
    let statusFrame;
    let sawEnd = false;
    while ((!openedFrame || chunks.length < 3) && Date.now() < deadline) {
      const frame = await mux.nextFrame(5_000);
      if (frame === null) {
        throw new Error(
          `remote.mux closed before expected frame arrived (job/follow output); logs:\n${host.logs()}`,
        );
      }
      if (frame.streamId !== "job-follow-1") continue;
      if (frame.type === "item" && frame.value.type === "opened") {
        openedFrame = frame.value;
      } else if (frame.type === "item" && frame.value.type === "output") {
        chunks.push(...frame.value.chunks);
      }
    }
    assert.ok(openedFrame, "expected job/follow opened frame");
    assert.equal(openedFrame.from, 0);
    assert.equal(openedFrame.job.id, runningJob.id);
    assert.deepEqual(
      chunks.map((c) => [c.channel, c.text]),
      [
        ["stdout", "stdout-line-1\n"],
        ["stderr", "stderr-line-1\n"],
        ["log", "phase-log-1\n"],
      ],
    );

    // Kill the running job -> outcome: "requested", then observe final output + killed status.
    const killRequested = await postRpc(webUrl, cookie, "job/kill", {
      sessionId,
      jobId: runningJob.id,
    });
    assert.equal(killRequested.result.ok, true);
    assert.deepEqual(killRequested.result.value, { outcome: "requested" });

    let killedInList = false;
    while (
      (!statusFrame || !sawEnd || !killedInList)
      && Date.now() < deadline
    ) {
      const frame = await mux.nextFrame(5_000);
      if (frame === null) {
        throw new Error(
          `remote.mux closed before expected frame arrived (job/kill terminal status); logs:\n${host.logs()}`,
        );
      }
      if (frame.streamId === "job-follow-1") {
        if (frame.type === "item" && frame.value.type === "output") {
          chunks.push(...frame.value.chunks);
        } else if (
          frame.type === "item"
          && frame.value.type === "status"
        ) {
          statusFrame = frame.value;
        } else if (frame.type === "end") {
          sawEnd = true;
        }
      } else if (
        frame.streamId === "job-list-1"
        && frame.type === "item"
        && frame.value.type === "rows"
      ) {
        if (
          frame.value.jobs.some(
            (j) => j.id === runningJob.id && j.status === "killed",
          )
        ) {
          killedInList = true;
        }
      }
    }
    assert.ok(statusFrame, "expected terminal job/follow status frame");
    assert.equal(statusFrame.job.status, "killed");
    assert.ok(
      chunks.some((c) => c.text.includes("closing-line")),
      "expected drained closing-line chunk before terminal status",
    );
    assert.equal(sawEnd, true);
    assert.equal(killedInList, true);

    // Killing an already-finished job returns already-finished.
    const killFinished = await postRpc(webUrl, cookie, "job/kill", {
      sessionId,
      jobId: runningJob.id,
    });
    assert.equal(killFinished.result.ok, true);
    assert.deepEqual(killFinished.result.value, {
      outcome: "already-finished",
    });

    // Killing an unknown job returns RemoteError("job/not-found").
    const killMissing = await postRpc(webUrl, cookie, "job/kill", {
      sessionId,
      jobId: "bash-does-not-exist",
    });
    assert.equal(killMissing.result.ok, false);
    assert.equal(killMissing.result.error.code, "job/not-found");

    mux.cancelStream("job-list-1");
    mux.close();
    host.child.stdin.write("METIS_SHUTDOWN\n");
    const status = await host.exited;
    assert.equal(status.code, 0);
  },
);

test(
  "builtin bundle mounts workspace-controller exposing authenticated workspace/follow, archiveSession, unarchiveSession, pinSession, and unpinSession",
  { timeout: 60_000 },
  async (t) => {
    const host = await launch(t);
    const { webUrl, authUrl } = await waitReady(host);
    const cookie = await authenticate(authUrl);

    const builtinPatchPath = join(
      host.home,
      "host-profile",
      "node_modules",
      "@metis",
      "host-builtin",
      "cordis.patch.yml",
    );
    const builtinPatch = JSON.parse(
      await readFile(builtinPatchPath, "utf8"),
    );
    const insertEntry = builtinPatch.find((entry) => Array.isArray(entry.insert));
    assert.ok(insertEntry, "builtin bundle should contain insert list");
    assert.deepEqual(
      insertEntry.insert.find(
        (entry) => entry.id === "workspace-controller",
      ),
      {
        id: "workspace-controller",
        name: "@deepseek-ai/dsh-api-workspace-controller",
      },
    );

    // Unauthenticated workspace/* RPCs and remote.mux upgrades must be rejected with 401.
    for (
      const method of [
        "workspace/archiveSession",
        "workspace/unarchiveSession",
        "workspace/pinSession",
        "workspace/unpinSession",
      ]
    ) {
      const unauth = await requestRpc(webUrl, undefined, method, {
        sessionId: "sess-unauth",
      });
      assert.equal(
        unauth.response.status,
        401,
        `unauthenticated ${method} must be rejected`,
      );
    }
    await assertWebSocketRejected(webUrl, null);

    const projectDir = await mkdtemp(
      join(tmpdir(), "metis-host-workspace-"),
    );
    registerCleanup(t, () => rm(projectDir, { recursive: true, force: true }));
    const opened = await postRpc(webUrl, cookie, "project/open", {
      path: projectDir,
    });
    assert.equal(opened.result.ok, true);
    const workspaceId = opened.result.value.projectId;
    const created = await postRpc(webUrl, cookie, "session/create", {
      workspaceId,
    });
    assert.equal(created.result.ok, true);
    const sessionId = created.result.value.sessionId;

    const mux = await openRemoteMuxConnection(webUrl, cookie);
    registerCleanup(t, () => mux.close());
    mux.openStream("ws-follow-1", "workspace/follow", {});

    const baseline = await mux.nextFrame(5_000);
    assert.equal(baseline.type, "item");
    assert.equal(baseline.streamId, "ws-follow-1");
    assert.equal(baseline.value.type, "baseline");
    assert.ok(
      baseline.value.value.items.some(
        (item) =>
          item.workspaceId === workspaceId
          && item.sessionIds.includes(sessionId),
      ),
      "workspace/follow baseline should include opened workspace and created session",
    );
    assert.deepEqual(baseline.value.value.archivedSessionIds, []);
    assert.deepEqual(baseline.value.value.pinnedSessionIds, []);

    const nextFollowValue = async (expectedType) => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const frame = await mux.nextFrame(5_000);
        if (frame === null) {
          throw new Error(
            `remote.mux closed before expected frame arrived (workspace/follow ${expectedType}); logs:\n${host.logs()}`,
          );
        }
        if (
          frame.type === "item"
          && frame.streamId === "ws-follow-1"
          && frame.value.type === expectedType
        ) {
          return frame.value;
        }
      }
      throw new Error(
        `timed out waiting for workspace/follow ${expectedType} frame; logs:\n${host.logs()}`,
      );
    };

    const pinned = await postRpc(webUrl, cookie, "workspace/pinSession", {
      sessionId,
    });
    assert.equal(pinned.result.ok, true);
    assert.deepEqual(pinned.result.value, {
      pinnedSessionIds: [sessionId],
    });
    const pinnedEvent = await nextFollowValue("pinned");
    assert.deepEqual(pinnedEvent.pinnedSessionIds, [sessionId]);

    const unpinned = await postRpc(
      webUrl,
      cookie,
      "workspace/unpinSession",
      {
        sessionId,
      },
    );
    assert.equal(unpinned.result.ok, true);
    assert.deepEqual(unpinned.result.value, { pinnedSessionIds: [] });
    const unpinnedEvent = await nextFollowValue("pinned");
    assert.deepEqual(unpinnedEvent.pinnedSessionIds, []);

    const archived = await postRpc(
      webUrl,
      cookie,
      "workspace/archiveSession",
      {
        sessionId,
      },
    );
    assert.equal(archived.result.ok, true);
    assert.deepEqual(archived.result.value, {
      archivedSessionIds: [sessionId],
    });
    const archivedEvent = await nextFollowValue("archived");
    assert.deepEqual(archivedEvent.archivedSessionIds, [sessionId]);

    const unarchived = await postRpc(
      webUrl,
      cookie,
      "workspace/unarchiveSession",
      { sessionId },
    );
    assert.equal(unarchived.result.ok, true);
    assert.deepEqual(unarchived.result.value, { archivedSessionIds: [] });
    const unarchivedEvent = await nextFollowValue("archived");
    assert.deepEqual(unarchivedEvent.archivedSessionIds, []);

    mux.cancelStream("ws-follow-1");
    mux.close();
    host.child.stdin.write("METIS_SHUTDOWN\n");
    const status = await host.exited;
    assert.equal(status.code, 0);
  },
);

test(
  "session-query-sqlite lazily creates cache/session-search.sqlite on first session/search and survives Host restart",
  { timeout: 60_000 },
  async (t) => {
    const stateRoot = await mkdtemp(join(tmpdir(), "metis-host-search-"));
    registerCleanup(t, () => rm(stateRoot, { recursive: true, force: true }));
    const projectDir = await mkdtemp(
      join(tmpdir(), "metis-host-search-proj-"),
    );
    registerCleanup(t, () => rm(projectDir, { recursive: true, force: true }));

    const first = await launch(t, { stateRoot, modelFixture: true });
    const { webUrl, authUrl } = await waitReady(first);
    const cookie = await authenticate(authUrl);

    const sqlitePath = join(
      await realpath(first.home),
      "cache",
      "session-search.sqlite",
    );

    const builtinPatchPath = join(
      first.home,
      "host-profile",
      "node_modules",
      "@metis",
      "host-builtin",
      "cordis.patch.yml",
    );
    const builtinPatch = JSON.parse(
      await readFile(builtinPatchPath, "utf8"),
    );
    assert.deepEqual(
      builtinPatch.find((entry) => entry.id === "session-query-sqlite"),
      {
        id: "session-query-sqlite",
        config: {
          path: sqlitePath,
          openAt: "first-search",
        },
      },
    );

    // Before any session/search call, SQLite must not have been opened/created.
    await assert.rejects(() => stat(sqlitePath), { code: "ENOENT" });

    const opened = await postRpc(webUrl, cookie, "project/open", {
      path: projectDir,
    });
    assert.equal(opened.result.ok, true);
    const created = await postRpc(webUrl, cookie, "session/create", {
      workspaceId: opened.result.value.projectId,
    });
    assert.equal(created.result.ok, true);
    const sessionId = created.result.value.sessionId;

    const token = "metis_lazy_sqlite_needle_9471";
    const prompt = await postRpc(webUrl, cookie, "session/prompt", {
      requestId: "search-host-test-1",
      sessionId,
      mode: "queue",
      content: [{ type: "text", text: `Please remember ${token}` }],
    });
    assert.equal(prompt.result.ok, true);

    const deadline = Date.now() + 15_000;
    let settled = false;
    while (!settled && Date.now() < deadline) {
      const state = await postRpc(webUrl, cookie, "session/state", {
        sessionId,
      });
      assert.equal(state.result.ok, true);
      if (!state.result.value.running && state.result.value.cursor > 1) {
        const page = await postRpc(webUrl, cookie, "session/page", {
          address: { kind: "session", sessionId },
          throughSeq: state.result.value.cursor,
        });
        assert.equal(page.result.ok, true);
        if (
          page.result.value.records.some(
            (record) => record.event.type === "assistant/message",
          )
        ) {
          settled = true;
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(
      settled,
      true,
      `prompt should settle before search; logs:\n${first.logs()}`,
    );

    // Creating a session and running a turn still must not create the SQLite file.
    await assert.rejects(() => stat(sqlitePath), { code: "ENOENT" });

    // First session/search lazily creates the SQLite database and finds the message.
    const firstSearch = await postRpc(webUrl, cookie, "session/search", {
      query: token,
    });
    assert.equal(
      firstSearch.result.ok,
      true,
      JSON.stringify(firstSearch.result),
    );
    const dbStat = await stat(sqlitePath);
    assert.equal(dbStat.isFile(), true);
    assert.equal(firstSearch.result.value.hasMore, false);
    const hit = firstSearch.result.value.items.find(
      (item) => item.sessionId === sessionId,
    );
    assert.ok(
      hit,
      `expected search hit for ${sessionId}: ${JSON.stringify(firstSearch.result.value)}`,
    );
    assert.ok(
      hit.snippet.includes(token),
      `expected snippet to include needle: ${JSON.stringify(hit)}`,
    );

    first.child.stdin.write("METIS_SHUTDOWN\n");
    const firstStatus = await first.exited;
    assert.equal(firstStatus.code, 0);

    // Restart Host against the same stateRoot and verify session/search still finds the persisted message.
    const second = await launch(t, { stateRoot, modelFixture: true });
    const restarted = await waitReady(second);
    const secondCookie = await authenticate(restarted.authUrl);

    const afterRestart = await postRpc(
      restarted.webUrl,
      secondCookie,
      "session/search",
      { query: token },
    );
    assert.equal(
      afterRestart.result.ok,
      true,
      JSON.stringify(afterRestart.result),
    );
    const restartedHit = afterRestart.result.value.items.find(
      (item) => item.sessionId === sessionId,
    );
    assert.ok(
      restartedHit,
      `expected search hit after Host restart: ${JSON.stringify(afterRestart.result.value)}`,
    );
    assert.ok(
      restartedHit.snippet.includes(token),
      `expected restarted snippet to include needle: ${JSON.stringify(restartedHit)}`,
    );

    second.child.stdin.write("METIS_SHUTDOWN\n");
    const secondStatus = await second.exited;
    assert.equal(secondStatus.code, 0);
  },
);

test(
  "directoryPicker/list and directoryPicker/createDirectory are unavailable on Metis Host even with valid auth",
  { timeout: 30_000 },
  async (t) => {
    const host = await launch(t);
    const { webUrl, authUrl } = await waitReady(host);
    const cookie = await authenticate(authUrl);

    const probeDir = await mkdtemp(join(tmpdir(), "metis-dir-picker-neg-"));
    registerCleanup(t, () => rm(probeDir, { recursive: true, force: true }));
    const createdSubdir = join(probeDir, "should-not-exist");

    for (
      const { method, args } of [
        { method: "directoryPicker/list", args: { path: probeDir } },
        {
          method: "directoryPicker/createDirectory",
          args: { path: probeDir, name: "should-not-exist" },
        },
      ]
    ) {
      const envelope = await postRpcArgs(webUrl, cookie, method, args);
      assert.equal(
        envelope.result.ok,
        false,
        `${method} must be rejected on Metis Host`,
      );
      assert.equal(
        envelope.result.error.code,
        "gateway/service-unavailable",
        `${method} must fail with gateway/service-unavailable: ${JSON.stringify(envelope.result)}`,
      );
    }

    await assert.rejects(() => stat(createdSubdir), { code: "ENOENT" });

    host.child.stdin.write("METIS_SHUTDOWN\n");
    const status = await host.exited;
    assert.equal(status.code, 0);
  },
);

test(
  "builtin bundle mounts session-stats and exposes stats and token-meter projections across projections, follow, and observeProjections",
  { timeout: 45_000 },
  async (t) => {
    const host = await launch(t, { modelFixture: true });
    const { webUrl, authUrl } = await waitReady(host);
    const cookie = await authenticate(authUrl);

    const projectDir = join(host.stateRoot, "stats-project");
    await mkdir(projectDir, { recursive: true });
    const opened = await postRpc(webUrl, cookie, "project/open", {
      path: projectDir,
    });
    assert.equal(opened.result.ok, true, JSON.stringify(opened.result));

    const created = await postRpc(webUrl, cookie, "session/create", {
      workspaceId: opened.result.value.projectId,
    });
    assert.equal(created.result.ok, true, JSON.stringify(created.result));
    const sessionId = created.result.value.sessionId;

    // 1. Fresh session/projections exposes sessionStats alongside dsh-token-meter keys.
    const initialProjections = await postRpc(
      webUrl,
      cookie,
      "session/projections",
      { sessionId },
    );
    assert.equal(
      initialProjections.result.ok,
      true,
      JSON.stringify(initialProjections.result),
    );
    assert.equal(initialProjections.result.value?.kind, "sequenced");
    assert.equal(typeof initialProjections.result.value.asOfSeq, "number");
    assert.deepEqual(initialProjections.result.value.values.sessionStats, {
      turns: 0,
      steps: 0,
      llmMs: 0,
      toolMs: 0,
      ttftMs: 0,
      ttftSteps: 0,
      decodeMs: 0,
      decodeTokens: 0,
    });
    assert.deepEqual(initialProjections.result.value.values.tokenUsage, {
      uncachedInputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });
    assert.deepEqual(
      initialProjections.result.value.values.contextPressure,
      {},
    );
    assert.deepEqual(
      initialProjections.result.value.values.contextBreakdown,
      {
        systemTokens: 0,
        toolsTokens: 0,
        messageTokens: 0,
      },
    );

    const mux = await openRemoteMuxConnection(webUrl, cookie);
    registerCleanup(t, () => mux.close());

    const bufferedByStream = new Map();
    const nextStreamItem = async (streamId, label) => {
      const buffered = bufferedByStream.get(streamId);
      if (buffered && buffered.length > 0) {
        return buffered.shift();
      }
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const remaining = Math.max(100, deadline - Date.now());
        const frame = await mux.nextFrame(remaining);
        if (frame === null) {
          throw new Error(
            `remote.mux closed while waiting for ${streamId} (${label})\n${host.logs()}`,
          );
        }
        if (frame.type === "item") {
          if (frame.streamId === streamId) {
            return frame.value;
          }
          const queue = bufferedByStream.get(frame.streamId) ?? [];
          queue.push(frame.value);
          bufferedByStream.set(frame.streamId, queue);
        }
      }
      throw new Error(
        `timed out waiting for ${streamId} (${label})\n${host.logs()}`,
      );
    };

    // 2. session/follow opening snapshot carries the same projection baseline.
    mux.openStream("follow-initial", "session/follow", {
      request: {
        address: { kind: "session", sessionId },
        activate: false,
      },
    });
    const initialSnapshot = await nextStreamItem(
      "follow-initial",
      "initial follow snapshot",
    );
    assert.equal(initialSnapshot.type, "snapshot");
    assert.equal(
      initialSnapshot.projections.asOfSeq,
      initialProjections.result.value.asOfSeq,
    );
    assert.deepEqual(
      initialSnapshot.projections.values.sessionStats,
      initialProjections.result.value.values.sessionStats,
    );
    assert.deepEqual(
      initialSnapshot.projections.values.tokenUsage,
      initialProjections.result.value.values.tokenUsage,
    );
    assert.deepEqual(
      initialSnapshot.projections.values.contextPressure,
      initialProjections.result.value.values.contextPressure,
    );
    assert.deepEqual(
      initialSnapshot.projections.values.contextBreakdown,
      initialProjections.result.value.values.contextBreakdown,
    );
    mux.cancelStream("follow-initial");

    // 3. session/observeProjections emits ready first, then sequenced change frames.
    mux.openStream("obs-proj-1", "session/observeProjections", {
      request: { sessionId },
    });
    const readyFrame = await nextStreamItem(
      "obs-proj-1",
      "observeProjections ready",
    );
    assert.deepEqual(readyFrame, { type: "ready" });

    // Run one deterministic turn using modelFixture.
    const promptAccepted = await postRpc(webUrl, cookie, "session/prompt", {
      sessionId,
      requestId: "metis:test-device:stats-turn-1",
      mode: "queue",
      content: [{ type: "text", text: "Hello projection stats" }],
    });
    assert.equal(
      promptAccepted.result.ok,
      true,
      JSON.stringify(promptAccepted.result),
    );
    assert.deepEqual(promptAccepted.result.value, { accepted: true });

    const observedFrames = [];
    const seenKeys = new Set();
    const latestValues = new Map();
    let lastSeq = -1;
    const deadline = Date.now() + 15_000;
    while (
      !(
        seenKeys.has("sessionStats")
        && seenKeys.has("tokenUsage")
        && seenKeys.has("contextPressure")
        && seenKeys.has("contextBreakdown")
        && latestValues.get("sessionStats")?.turns === 1
        && latestValues.get("sessionStats")?.steps === 1
      )
    ) {
      if (Date.now() >= deadline) {
        throw new Error(
          `timed out waiting for projection updates; seen=${JSON.stringify([...seenKeys])} frames=${
            JSON.stringify(
              observedFrames,
            )
          }\n${host.logs()}`,
        );
      }
      const frame = await nextStreamItem(
        "obs-proj-1",
        "projection update",
      );
      assert.equal(frame.type, "projection");
      assert.equal(typeof frame.seq, "number");
      assert.ok(
        frame.seq > lastSeq,
        `projection seq must increase: prev=${lastSeq} next=${frame.seq}`,
      );
      lastSeq = frame.seq;
      assert.ok(Array.isArray(frame.changes) && frame.changes.length > 0);
      for (const entry of frame.changes) {
        assert.equal(typeof entry.key, "string");
        seenKeys.add(entry.key);
        latestValues.set(entry.key, entry.val);
      }
      observedFrames.push(frame);
    }

    // Wait for the turn to settle completely before checking final snapshots.
    const waited = await postRpc(webUrl, cookie, "session/wait", {
      sessionId,
      timeoutMs: 10_000,
    });
    assert.equal(waited.result.ok, true, JSON.stringify(waited.result));
    assert.equal(waited.result.value.reason, "idle");

    // 4. session/projections reflects the completed turn across all four projection keys.
    const finalProjections = await postRpc(
      webUrl,
      cookie,
      "session/projections",
      { sessionId },
    );
    assert.equal(
      finalProjections.result.ok,
      true,
      JSON.stringify(finalProjections.result),
    );
    assert.equal(finalProjections.result.value?.kind, "sequenced");
    assert.ok(
      finalProjections.result.value.asOfSeq >= lastSeq,
      `expected asOfSeq (${finalProjections.result.value.asOfSeq}) >= lastSeq (${lastSeq})`,
    );

    const { sessionStats, tokenUsage, contextPressure, contextBreakdown } = finalProjections.result.value.values;

    assert.deepEqual(Object.keys(sessionStats).sort(), [
      "decodeMs",
      "decodeTokens",
      "llmMs",
      "steps",
      "toolMs",
      "ttftMs",
      "ttftSteps",
      "turns",
    ]);
    assert.equal(sessionStats.turns, 1);
    assert.equal(sessionStats.steps, 1);
    assert.equal(sessionStats.ttftSteps, 1);
    assert.equal(sessionStats.decodeTokens, 8);
    assert.equal(sessionStats.toolMs, 0);
    assert.ok(
      typeof sessionStats.llmMs === "number" && sessionStats.llmMs >= 0,
    );
    assert.ok(
      typeof sessionStats.ttftMs === "number" && sessionStats.ttftMs >= 0,
    );
    assert.ok(
      typeof sessionStats.decodeMs === "number"
        && sessionStats.decodeMs >= 0,
    );

    assert.deepEqual(tokenUsage, {
      uncachedInputTokens: 12,
      outputTokens: 8,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });

    assert.equal(contextPressure.contextWindow, 128_000);
    assert.equal(contextPressure.pressureTokens, 12);
    assert.ok(
      Number.isInteger(contextPressure.projectedTokens)
        && contextPressure.projectedTokens >= 12,
      `unexpected contextPressure: ${JSON.stringify(contextPressure)}`,
    );

    assert.deepEqual(Object.keys(contextBreakdown).sort(), [
      "messageTokens",
      "systemTokens",
      "toolsTokens",
    ]);
    assert.ok(
      Number.isInteger(contextBreakdown.systemTokens)
        && contextBreakdown.systemTokens >= 0,
    );
    assert.ok(
      Number.isInteger(contextBreakdown.toolsTokens)
        && contextBreakdown.toolsTokens >= 0,
    );
    assert.ok(
      Number.isInteger(contextBreakdown.messageTokens)
        && contextBreakdown.messageTokens > 0,
    );

    // 5. A fresh session/follow snapshot after the turn carries the exact same projections.
    mux.openStream("follow-after", "session/follow", {
      request: {
        address: { kind: "session", sessionId },
        activate: false,
      },
    });
    const afterSnapshot = await nextStreamItem(
      "follow-after",
      "post-turn follow snapshot",
    );
    assert.equal(afterSnapshot.type, "snapshot");
    assert.equal(
      afterSnapshot.projections.asOfSeq,
      finalProjections.result.value.asOfSeq,
    );
    assert.deepEqual(
      afterSnapshot.projections.values.sessionStats,
      sessionStats,
    );
    assert.deepEqual(
      afterSnapshot.projections.values.tokenUsage,
      tokenUsage,
    );
    assert.deepEqual(
      afterSnapshot.projections.values.contextPressure,
      contextPressure,
    );
    assert.deepEqual(
      afterSnapshot.projections.values.contextBreakdown,
      contextBreakdown,
    );

    mux.cancelStream("follow-after");
    mux.cancelStream("obs-proj-1");
    mux.close();

    host.child.stdin.write("METIS_SHUTDOWN\n");
    const status = await host.exited;
    assert.equal(status.code, 0);
  },
);

test(
  "builtin bundle mounts file-upload, attachments, and fileReferences plugins with exact wire payloads",
  { timeout: 45_000 },
  async (t) => {
    const host = await launch(t, { modelFixture: true });
    const { webUrl, authUrl } = await waitReady(host);
    const cookie = await authenticate(authUrl);

    const projectDir = join(host.stateRoot, "attachments-project");
    await mkdir(join(projectDir, "src"), { recursive: true });
    await writeFile(
      join(projectDir, "README.md"),
      "# Attachments Test\n",
      "utf8",
    );
    await writeFile(
      join(projectDir, "src", "main.rs"),
      "fn main() {}\n",
      "utf8",
    );

    const opened = await postRpc(webUrl, cookie, "project/open", {
      path: projectDir,
    });
    assert.equal(opened.result.ok, true, JSON.stringify(opened.result));

    const created = await postRpc(webUrl, cookie, "session/create", {
      workspaceId: opened.result.value.projectId,
    });
    assert.equal(created.result.ok, true, JSON.stringify(created.result));
    const sessionId = created.result.value.sessionId;

    // 1. session/projections exposes host-wide imageLimits.
    const projections = await postRpc(
      webUrl,
      cookie,
      "session/projections",
      {
        sessionId,
      },
    );
    assert.equal(
      projections.result.ok,
      true,
      JSON.stringify(projections.result),
    );
    assert.equal(projections.result.value?.kind, "sequenced");
    const imageLimits = projections.result.value.values.imageLimits;
    assert.ok(imageLimits, "imageLimits projection must be present");
    assert.deepEqual(Object.keys(imageLimits).sort(), [
      "maxImageBytes",
      "maxImageDimension",
      "maxImagePixels",
      "maxImagesPerMessage",
      "maxMessageImageBytes",
      "mediaTypes",
    ]);
    assert.ok(
      Number.isInteger(imageLimits.maxImageBytes)
        && imageLimits.maxImageBytes > 0,
    );
    assert.ok(
      Number.isInteger(imageLimits.maxImagesPerMessage)
        && imageLimits.maxImagesPerMessage > 0,
    );
    assert.ok(
      Number.isInteger(imageLimits.maxMessageImageBytes)
        && imageLimits.maxMessageImageBytes > 0,
    );
    assert.ok(
      Number.isInteger(imageLimits.maxImagePixels)
        && imageLimits.maxImagePixels > 0,
    );
    assert.ok(
      Number.isInteger(imageLimits.maxImageDimension)
        && imageLimits.maxImageDimension > 0,
    );
    assert.ok(
      Array.isArray(imageLimits.mediaTypes)
        && imageLimits.mediaTypes.includes("image/png"),
    );

    // 2. Unauthenticated uploadFileBinary is rejected.
    const unauthUploadUrl = new URL(
      "/api/session/uploadFileBinary",
      webUrl,
    );
    unauthUploadUrl.searchParams.set("sessionId", sessionId);
    unauthUploadUrl.searchParams.set("name", "note.txt");
    const unauthUpload = await fetch(unauthUploadUrl, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: Buffer.from("hello"),
      signal: AbortSignal.timeout(10_000),
    });
    assert.ok(
      unauthUpload.status === 401 || unauthUpload.status === 403,
      `expected 401/403 for unauthenticated upload, got ${unauthUpload.status}`,
    );

    // 3. Raw file upload via POST /api/session/uploadFileBinary returns { ok: true, value: { receiptId, file } }.
    const rawPayload = Buffer.from("attachment-smoke-payload\n", "utf8");
    const fileUploadUrl = new URL("/api/session/uploadFileBinary", webUrl);
    fileUploadUrl.searchParams.set("sessionId", sessionId);
    fileUploadUrl.searchParams.set("name", "notes final.txt");
    const fileUploadRes = await fetch(fileUploadUrl, {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/octet-stream",
      },
      body: rawPayload,
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(fileUploadRes.status, 200);
    const fileUploadBody = await fileUploadRes.json();
    assert.equal(fileUploadBody.ok, true, JSON.stringify(fileUploadBody));
    assert.equal(typeof fileUploadBody.value.receiptId, "string");
    assert.ok(fileUploadBody.value.receiptId.length > 0);
    assert.equal(typeof fileUploadBody.value.file.attachmentId, "string");
    assert.ok(fileUploadBody.value.file.attachmentId.length > 0);
    assert.equal(fileUploadBody.value.file.name, "notes final.txt");
    assert.equal(fileUploadBody.value.file.bytes, rawPayload.byteLength);

    // 4. session/prompt accepts { type: "file", receiptId } and persists the staged file attachment.
    const filePrompt = await postRpc(webUrl, cookie, "session/prompt", {
      requestId: "attach-smoke-file-1",
      sessionId,
      mode: "queue",
      content: [
        { type: "text", text: "Inspect the uploaded file" },
        { type: "file", receiptId: fileUploadBody.value.receiptId },
      ],
    });
    assert.equal(
      filePrompt.result.ok,
      true,
      JSON.stringify(filePrompt.result),
    );
    assert.deepEqual(filePrompt.result.value, { accepted: true });

    const waited = await postRpc(webUrl, cookie, "session/wait", {
      sessionId,
      timeoutMs: 10_000,
    });
    assert.equal(waited.result.ok, true, JSON.stringify(waited.result));

    const history = await postRpc(webUrl, cookie, "session/events", {
      address: { kind: "session", sessionId },
    });
    assert.equal(history.result.ok, true, JSON.stringify(history.result));
    const userMsg = history.result.value.records.find(
      (record) => record.type === "event" && record.event.type === "user/message",
    );
    assert.ok(userMsg, "user/message event must be persisted");
    const persistedFilePart = userMsg.event.data.content.find(
      (part) => part.type === "file",
    );
    assert.deepEqual(persistedFilePart, {
      type: "file",
      attachment: {
        attachmentId: fileUploadBody.value.file.attachmentId,
        name: fileUploadBody.value.file.name,
        bytes: fileUploadBody.value.file.bytes,
      },
    });

    // 5. PNG image upload via POST /api/session/uploadFileBinary?mediaType=image/png returns { ok: true, value: { receiptId, image } }.
    const tinyPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
      "base64",
    );
    const imageUploadUrl = new URL("/api/session/uploadFileBinary", webUrl);
    imageUploadUrl.searchParams.set("sessionId", sessionId);
    imageUploadUrl.searchParams.set("name", "pixel.png");
    imageUploadUrl.searchParams.set("mediaType", "image/png");
    const imageUploadRes = await fetch(imageUploadUrl, {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/octet-stream",
      },
      body: tinyPng,
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(imageUploadRes.status, 200);
    const imageUploadBody = await imageUploadRes.json();
    assert.equal(imageUploadBody.ok, true, JSON.stringify(imageUploadBody));
    assert.equal(typeof imageUploadBody.value.receiptId, "string");
    assert.ok(imageUploadBody.value.receiptId.length > 0);
    const uploadedImage = imageUploadBody.value.image;
    assert.equal(typeof uploadedImage.attachmentId, "string");
    assert.equal(uploadedImage.mediaType, "image/png");
    assert.equal(uploadedImage.width, 1);
    assert.equal(uploadedImage.height, 1);
    assert.equal(uploadedImage.name, "pixel.png");
    assert.ok(
      Number.isInteger(uploadedImage.bytes) && uploadedImage.bytes > 0,
    );

    // Unsupported image mediaType returns { ok: false, error } with UNSUPPORTED_IMAGE_TYPE.
    const badImageUrl = new URL("/api/session/uploadFileBinary", webUrl);
    badImageUrl.searchParams.set("sessionId", sessionId);
    badImageUrl.searchParams.set("mediaType", "image/svg+xml");
    const badImageRes = await fetch(badImageUrl, {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/octet-stream",
      },
      body: Buffer.from("<svg/>"),
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(badImageRes.status, 200);
    const badImageBody = await badImageRes.json();
    assert.equal(badImageBody.ok, false);
    assert.equal(badImageBody.error.code, "session/attachment-invalid");
    assert.equal(
      badImageBody.error.details.reason,
      "UNSUPPORTED_IMAGE_TYPE",
    );

    // 6. session/attachment reads back the stored PNG attachment as base64.
    const readBack = await postRpc(webUrl, cookie, "session/attachment", {
      sessionId,
      attachment: uploadedImage,
    });
    assert.equal(readBack.result.ok, true, JSON.stringify(readBack.result));
    assert.deepEqual(readBack.result.value.attachment, uploadedImage);
    const decodedBytes = Buffer.from(readBack.result.value.data, "base64");
    assert.equal(decodedBytes.byteLength, uploadedImage.bytes);
    // PNG magic signature: 89 50 4E 47 0D 0A 1A 0A
    assert.deepEqual(
      [...decodedBytes.subarray(0, 8)],
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    );

    // Submitting the staged image receipt to the text-only fixture returns MODEL_DOES_NOT_SUPPORT_IMAGES.
    const rejectedImagePrompt = await postRpc(
      webUrl,
      cookie,
      "session/prompt",
      {
        requestId: "attach-smoke-image-1",
        sessionId,
        mode: "queue",
        content: [
          {
            type: "file",
            receiptId: imageUploadBody.value.receiptId,
          },
        ],
      },
    );
    assert.equal(rejectedImagePrompt.result.ok, false);
    assert.equal(
      rejectedImagePrompt.result.error.code,
      "session/attachment-invalid",
    );
    assert.equal(
      rejectedImagePrompt.result.error.details.reason,
      "MODEL_DOES_NOT_SUPPORT_IMAGES",
    );

    // 7. fileReferences/list returns deterministic file & directory candidates for the Session cwd.
    const rootRefs = await postRpcArgs(
      webUrl,
      cookie,
      "fileReferences/list",
      {
        agentId: sessionId,
        query: "",
      },
    );
    assert.equal(rootRefs.result.ok, true, JSON.stringify(rootRefs.result));
    assert.ok(
      rootRefs.result.value.some(
        (c) => c.path === "README.md" && c.kind === "file",
      ),
      JSON.stringify(rootRefs.result.value),
    );
    assert.ok(
      rootRefs.result.value.some(
        (c) => c.path === "src" && c.kind === "directory",
      ),
      JSON.stringify(rootRefs.result.value),
    );

    const nestedRefs = await postRpcArgs(
      webUrl,
      cookie,
      "fileReferences/list",
      {
        agentId: sessionId,
        query: "main",
      },
    );
    assert.equal(
      nestedRefs.result.ok,
      true,
      JSON.stringify(nestedRefs.result),
    );
    assert.deepEqual(nestedRefs.result.value, [
      { path: "src/main.rs", kind: "file" },
    ]);

    host.child.stdin.write("METIS_SHUTDOWN\n");
    const status = await host.exited;
    assert.equal(status.code, 0);
  },
);
