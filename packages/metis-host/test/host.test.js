import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { projectKey, writeItem } from "@metis/work";

const hostPath = fileURLToPath(new URL("../lib/host.js", import.meta.url));
let nextRpcId = 0;

async function launch(
  t,
  {
    modelFixture = false,
    dedicatedHome = false,
    homePatch = undefined,
    env = process.env,
  } = {},
) {
  const stateRoot = await mkdtemp(join(tmpdir(), "metis-host-"));
  const home = dedicatedHome ? stateRoot : join(stateRoot, "host");
  await mkdir(home, { recursive: true });
  if (dedicatedHome) {
    const marker = join(home, ".metis-state-root");
    await writeFile(marker, "", { mode: 0o600 });
    if (process.platform !== "win32") await chmod(marker, 0o600);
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
    await writeFile(join(home, "cordis.patch.yml"), JSON.stringify(homePatch));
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

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await exited;
    await rm(stateRoot, { recursive: true, force: true });
  });
  return { child, exited, home, logs: () => logs, ready };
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

async function requestRpc(webUrl, cookie, method, request) {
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
      payload: { args: { request } },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  return { response, rpcId };
}

async function postRpc(webUrl, cookie, method, request) {
  const { response, rpcId } = await requestRpc(
    webUrl,
    cookie,
    method,
    request,
  );
  assert.equal(response.status, 200);
  const envelope = await response.json();
  assert.equal(envelope.type, "server-response");
  assert.equal(envelope.rpcId, rpcId);
  return envelope;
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

    const credentials = join(host.home, "credentials.yaml");
    assert.ok((await readFile(credentials)).length > 0);
    const patch = JSON.parse(
      await readFile(join(host.home, "host-profile", "cordis.patch.yml"), "utf8"),
    );
    assert.equal(patch[0].config.path, credentials);
    assert.equal(patch[1].config.root, join(host.home, "sessions"));
    assert.equal(patch[2].config.root, join(host.home, "storages"));
    assert.ok((await stat(join(host.home, "sessions"))).isDirectory());
    assert.ok((await stat(join(host.home, "storages"))).isDirectory());
    assert.ok((await stat(join(host.home, "cache"))).isDirectory());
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
    t.after(() => rm(sandbox, { recursive: true, force: true }));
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
  "workbench prompts validate selection, bind it durably, and deduplicate settled retries",
  {
    timeout: 30_000,
  },
  async (t) => {
    const host = await launch(t, { modelFixture: true });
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
      path: host.home,
    });
    assert.equal(opened.result.ok, true, JSON.stringify(opened.result));
    const created = await postRpc(webUrl, cookie, "session/create", {
      workspaceId: opened.result.value.projectId,
    });
    assert.equal(created.result.ok, true, JSON.stringify(created.result));
    const sessionId = created.result.value.sessionId;
    const state = async () => {
      const response = await postRpc(webUrl, cookie, "session/state", {
        sessionId,
      });
      assert.equal(
        response.result.ok,
        true,
        JSON.stringify(response.result),
      );
      return response.result.value;
    };
    const initialState = await state();

    const invalid = await postRpc(webUrl, cookie, "workbench/prompt", {
      sessionId,
      requestId: "invalid-effort",
      text: "must not be admitted",
      provider: "metis-model-reasoning",
      model: "metis-shared",
      reasoningEffort: "unsupported",
    });
    assert.equal(invalid.result.ok, false);
    assert.equal(invalid.result.error.code, "session/model-unavailable");
    const afterInvalid = await state();
    assert.equal(afterInvalid.running, false);
    assert.equal(afterInvalid.cursor, initialState.cursor);
    assert.deepEqual(afterInvalid.queue, initialState.queue);

    const requestId = "fixture-route-effort";
    const accepted = await postRpc(webUrl, cookie, "workbench/prompt", {
      sessionId,
      requestId,
      text: "Verify the selected fixture route and effort.",
      provider: "metis-model-reasoning",
      model: "metis-shared",
      reasoningEffort: "high",
    });
    assert.equal(accepted.result.ok, true, JSON.stringify(accepted.result));
    assert.equal(accepted.result.value.accepted, true);
    assert.ok(Number.isSafeInteger(accepted.result.value.admittedThrough));

    const deadline = Date.now() + 10_000;
    let settledState;
    while (Date.now() < deadline) {
      settledState = await state();
      if (
        !settledState.running
        && settledState.cursor > accepted.result.value.admittedThrough
      ) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(
      settledState
        && !settledState.running
        && settledState.cursor > accepted.result.value.admittedThrough,
      `prompt did not settle: ${JSON.stringify(settledState)}`,
    );

    const page = await postRpc(webUrl, cookie, "session/page", {
      address: { kind: "session", sessionId },
      throughSeq: settledState.cursor,
    });
    assert.equal(page.result.ok, true, JSON.stringify(page.result));
    const events = page.result.value.records.map((record) => record.event);
    const selection = events.find(
      (event) => event.type === "model/selection",
    );
    assert.ok(
      selection,
      "durable Session page should contain the selected model",
    );
    assert.equal(selection.data.provider, "metis-model-reasoning");
    assert.equal(selection.data.model, "metis-shared");
    assert.equal(selection.data.reasoningEffort, "high");
    const assistantMessages = events.filter(
      (event) => event.type === "assistant/message",
    );
    assert.equal(assistantMessages.length, 1);
    assert.equal(
      assistantMessages[0].data.message.source.provider,
      "metis-model-reasoning",
    );
    assert.equal(
      assistantMessages[0].data.message.source.model,
      "metis-shared",
    );
    const output = assistantMessages[0].data.message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\n");
    assert.match(output, /Effort: `high`/u);

    const retry = await postRpc(webUrl, cookie, "workbench/prompt", {
      sessionId,
      requestId,
      text: "Verify the selected fixture route and effort.",
      provider: "metis-model-reasoning",
      model: "metis-shared",
      reasoningEffort: "high",
    });
    assert.equal(retry.result.ok, true, JSON.stringify(retry.result));
    assert.deepEqual(retry.result.value, { accepted: true });
    const afterRetry = await state();
    assert.equal(
      afterRetry.cursor,
      settledState.cursor,
      "settled retry must not append a second turn",
    );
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
  "work RPC reads the item graph and maps claim errors",
  {
    timeout: 30_000,
  },
  async (t) => {
    const store = await mkdtemp(join(tmpdir(), "metis-work-store-"));
    const host = await launch(t, {
      env: { ...process.env, METIS_HOME: store },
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

    const project = await mkdtemp(join(tmpdir(), "metis-work-project-"));
    try {
      await writeFile(join(project, "README.md"), "readme\n");
      await writeFile(join(project, "proof.txt"), "ok\n");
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

      // The ledger lives outside the project; seed it through the same root
      // the host process resolves from METIS_HOME.
      writeItem(project, {
        schema: 1,
        id: "A-1",
        title: "first",
        area: "harness",
        decision: "proposed",
        owner: "loon",
        opened: "2026-12-01",
        exit: "works",
        check: { kind: "file", path: "proof.txt" },
        evidence: ["README.md"],
        writes: [],
        dependsOn: [],
      }, join(store, "work", projectKey(project)));

      const opened = await postRpc(webUrl, cookie, "project/open", {
        path: project,
      });
      assert.equal(opened.result.ok, true, JSON.stringify(opened.result));
      const projectId = opened.result.value.projectId;

      const state = await postRpc(webUrl, cookie, "work/state", {
        projectId,
      });
      assert.equal(state.result.ok, true, JSON.stringify(state.result));
      assert.equal(state.result.value.items.length, 1);
      assert.equal(state.result.value.items[0].item.id, "A-1");
      assert.equal(state.result.value.items[0].phase, "proposed");

      const card = await postRpc(webUrl, cookie, "work/card", {
        projectId,
        itemId: "A-1",
      });
      assert.equal(card.result.ok, true, JSON.stringify(card.result));
      assert.equal(card.result.value.id, "A-1");
      assert.deepEqual(card.result.value.blockedBy, []);

      const claim = await postRpc(webUrl, cookie, "work/claim", {
        projectId,
        itemId: "A-1",
        agent: "test",
      });
      assert.equal(claim.result.ok, false);
      assert.equal(claim.result.error.code, "work/not-accepted");

      const decided = await postRpc(webUrl, cookie, "work/decide", {
        projectId,
        itemId: "A-1",
        decision: "accepted",
      });
      assert.equal(decided.result.ok, true, JSON.stringify(decided.result));

      const claimed = await postRpc(webUrl, cookie, "work/claim", {
        projectId,
        itemId: "A-1",
        agent: "test",
      });
      assert.equal(claimed.result.ok, true, JSON.stringify(claimed.result));

      const checkpointed = await postRpc(webUrl, cookie, "work/checkpoint", {
        projectId,
        itemId: "A-1",
      });
      assert.equal(checkpointed.result.ok, true, JSON.stringify(checkpointed.result));

      const submitted = await postRpc(webUrl, cookie, "work/submit", {
        projectId,
        itemId: "A-1",
        agent: "test",
      });
      assert.equal(submitted.result.ok, true, JSON.stringify(submitted.result));
      assert.equal(submitted.result.value.phase, "verified");

      const closed = await postRpc(webUrl, cookie, "work/close", {
        projectId,
        itemId: "A-1",
        ref: "PR #1",
      });
      assert.equal(closed.result.ok, true, JSON.stringify(closed.result));
      assert.equal(closed.result.value.ref, "PR #1");

      const afterClose = await postRpc(webUrl, cookie, "work/card", {
        projectId,
        itemId: "A-1",
      });
      assert.equal(afterClose.result.ok, true, JSON.stringify(afterClose.result));
      assert.equal(afterClose.result.value.phase, "done");

      const deleted = await postRpc(webUrl, cookie, "work/delete", {
        projectId,
        itemId: "A-1",
      });
      assert.equal(deleted.result.ok, true, JSON.stringify(deleted.result));
      assert.equal(deleted.result.value.deleted, true);

      const afterDelete = await postRpc(webUrl, cookie, "work/state", {
        projectId,
      });
      assert.equal(afterDelete.result.ok, true, JSON.stringify(afterDelete.result));
      assert.equal(afterDelete.result.value.items.length, 0);
    } finally {
      await rm(project, { recursive: true, force: true });
    }
  },
);

test(
  "user home patch cannot expose a non-loopback listener, bypass auth, or redirect credentials",
  { timeout: 30_000 },
  async (t) => {
    const cases = [
      {
        name: "non-loopback bind host",
        patch: [{ id: "webserver", config: { host: "192.0.2.10", port: 0 } }],
        pattern: /refuses non-loopback webserver bind address/u,
      },
      {
        name: "wildcard bind host",
        patch: [{ id: "webserver", config: { host: "0.0.0.0", port: 0 } }],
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
        patch: [{ id: "connection", config: { trustedHosts: ["evil.example"] } }],
        pattern: /refuses non-empty connection\.trustedHosts override/u,
      },
      {
        name: "redirected credentials path",
        patch: [{ id: "credentials", config: { path: join(tmpdir(), "redirected-creds.yaml") } }],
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
                config: { path: join(tmpdir(), "rogue-creds.yaml") },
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
                config: { path: join(tmpdir(), "rogue-creds.yaml") },
              },
            ],
          },
        ],
        pattern: /refuses credentials\.path override/u,
      },
    ];

    for (const item of cases) {
      const host = await launch(t, { homePatch: item.patch });
      const result = await Promise.race([
        host.ready.then((ready) => ({ kind: "ready", ready })),
        host.exited.then((status) => ({ kind: "exited", status })),
      ]);
      assert.equal(
        result.kind,
        "exited",
        `${item.name} must fail closed before METIS_READY`,
      );
      assert.equal(result.status.code, 1, `${item.name} must exit non-zero`);
      assert.match(host.logs(), item.pattern, `${item.name} logs: ${host.logs()}`);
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

    const sandbox = await mkdtemp(join(tmpdir(), "metis-project-boundary-"));
    t.after(async () => {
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

    const opened = await postRpc(webUrl, cookie, "project/open", { path: project });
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
      assert.equal(read.result.ok, false, `read must reject ${candidate}`);
      assert.equal(read.result.error.code, "project/path-outside");

      const write = await postRpc(webUrl, cookie, "project/write", {
        projectId,
        path: candidate,
        content: "tampered\n",
      });
      assert.equal(write.result.ok, false, `write must reject ${candidate}`);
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
    ];

    for (const item of cases) {
      const host = await launch(t, {
        homePatch: [{ id: "webserver", config: { host: item.sample, port: 0 } }],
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
