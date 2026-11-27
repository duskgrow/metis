import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const hostPath = fileURLToPath(new URL("../lib/host.js", import.meta.url));
let nextRpcId = 0;

async function launch(t, { modelFixture = false } = {}) {
  const home = await mkdtemp(join(tmpdir(), "metis-host-"));
  if (modelFixture) {
    const fixture = fileURLToPath(new URL("./model-fixture.js", import.meta.url));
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
  }
  const child = spawn(process.execPath, [hostPath], {
    env: { ...process.env, DSH_HOME: home },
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
        const [, webUrl, authUrl] = line.split("\t");
        readyResolve({ webUrl, authUrl });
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
    await rm(home, { recursive: true, force: true });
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
  const { response, rpcId } = await requestRpc(webUrl, cookie, method, request);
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
  assert.equal(status, 401, "unauthenticated WebSocket upgrade must be rejected");
}

test("the private host requires authentication and boots public dsh capabilities without a frontend", {
  timeout: 30_000,
}, async (t) => {
  const host = await launch(t);
  const { webUrl, authUrl } = await waitReady(host);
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
  assert.deepEqual(cancelled.result, { ok: true, value: { accepted: true } });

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
  await assert.rejects(fetch(webUrl, { signal: AbortSignal.timeout(1_000) }));
});

test("workbench prompts validate selection, bind it durably, and deduplicate settled retries", {
  timeout: 30_000,
}, async (t) => {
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

  const opened = await postRpc(webUrl, cookie, "project/open", { path: host.home });
  assert.equal(opened.result.ok, true, JSON.stringify(opened.result));
  const created = await postRpc(webUrl, cookie, "session/create", {
    workspaceId: opened.result.value.projectId,
  });
  assert.equal(created.result.ok, true, JSON.stringify(created.result));
  const sessionId = created.result.value.sessionId;
  const state = async () => {
    const response = await postRpc(webUrl, cookie, "session/state", { sessionId });
    assert.equal(response.result.ok, true, JSON.stringify(response.result));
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
    if (!settledState.running && settledState.cursor > accepted.result.value.admittedThrough) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(
    settledState && !settledState.running && settledState.cursor > accepted.result.value.admittedThrough,
    `prompt did not settle: ${JSON.stringify(settledState)}`,
  );

  const page = await postRpc(webUrl, cookie, "session/page", {
    address: { kind: "session", sessionId },
    throughSeq: settledState.cursor,
  });
  assert.equal(page.result.ok, true, JSON.stringify(page.result));
  const events = page.result.value.records.map((record) => record.event);
  const selection = events.find((event) => event.type === "model/selection");
  assert.ok(selection, "durable Session page should contain the selected model");
  assert.equal(selection.data.provider, "metis-model-reasoning");
  assert.equal(selection.data.model, "metis-shared");
  assert.equal(selection.data.reasoningEffort, "high");
  const assistantMessages = events.filter((event) => event.type === "assistant/message");
  assert.equal(assistantMessages.length, 1);
  assert.equal(assistantMessages[0].data.message.source.provider, "metis-model-reasoning");
  assert.equal(assistantMessages[0].data.message.source.model, "metis-shared");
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
  assert.equal(afterRetry.cursor, settledState.cursor, "settled retry must not append a second turn");
});

test("closing the watchdog pipe during boot stops the host before readiness", {
  timeout: 30_000,
}, async (t) => {
  const host = await launch(t);
  host.child.stdin.end();
  const result = await Promise.race([host.ready, host.exited]);
  assert.deepEqual(result, { code: 0, signal: null }, host.logs());
});

test("closing the watchdog pipe stops the host after readiness", {
  timeout: 30_000,
}, async (t) => {
  const host = await launch(t);
  const { webUrl } = await waitReady(host);
  host.child.stdin.end();
  const status = await host.exited;
  assert.deepEqual(status, { code: 0, signal: null });
  await assert.rejects(fetch(webUrl, { signal: AbortSignal.timeout(1_000) }));
});
