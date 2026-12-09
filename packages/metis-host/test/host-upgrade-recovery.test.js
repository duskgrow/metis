import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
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

import { replayRestartRecoverySnapshot } from "../lib/host-control.js";
import {
  consumeRestartRecoverySnapshot,
  HOST_RESTART_NOTICE_KIND,
  NOTICE_SUMMARY_MAX_CHARS,
  restartRecoveryPath,
} from "../lib/index.js";

const hostPath = fileURLToPath(new URL("../lib/host.js", import.meta.url));
const pluginEntryPath = fileURLToPath(
  new URL("../lib/index.js", import.meta.url),
);
const installAnchor = fileURLToPath(
  new URL("../package.json", import.meta.url),
);
const BUILTIN_BUNDLE_NAME = "@metis/host-builtin";
const PROFILE_ROOT_FILENAME = "cordis.yml";
const PROFILE_ROOT_CONFIG = "[]\n";

let nextRpcId = 0;

const testCleanups = new WeakMap();

// node:test runs `t.after` hooks in FIFO order; run per-test cleanups in LIFO
// order so child Hosts stop and release locks before temp stateRoots are removed.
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

function recoveryFixtureSource() {
  return `
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const provider = "metis-recovery-provider";
const model = "recovery-model";
const holdMarker = "METIS_HOLD_TURN";

function waitForAbort(signal) {
  if (signal?.aborted) return Promise.reject(signal.reason);
  return new Promise((_, reject) => {
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

class RecoveryAdapter {
  providerInfo(id) { return { id, name: id }; }
  providerRetryPolicy() { return undefined; }
  imageRequestPricing() { return undefined; }
  imageRequestTarget(_p, _m, img) { return { width: img.width, height: img.height, maxBytes: img.bytes }; }
  async listModels(p) { return [{ provider: p, id: model, name: "Recovery Model", inputModalities: ["text"] }]; }
  async resolveModel(p, m) {
    return { provider: p, id: m, name: "Recovery Model", inputModalities: ["text"], context: { contextWindow: 128000 } };
  }
  async prepareCall(p, m, signal) {
    return {
      model: await this.resolveModel(p, m, signal),
      stream: (options) => this.stream(options),
    };
  }
  async *stream(options) {
    if (options.purpose !== undefined) {
      yield { type: "finish", reason: { kind: "stop" } };
      return;
    }
    const lastUser = options.messages.findLast(
      (m) => m.role === "user" && (m.source?.kind === "user" || m.source?.kind === "metis-host-restart"),
    );
    const kind = lastUser?.source?.kind ?? "unknown";
    const text = (lastUser?.content ?? [])
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("\\n");
    if (text.includes(holdMarker)) {
      yield { type: "block-start", index: 0, blockType: "text" };
      yield { type: "text-delta", index: 0, text: "HOLDING" };
      console.log("[metis-recovery-fixture] turn held");
      await waitForAbort(options.signal);
      return;
    }
    const reply = \`ACK[\${kind}]: \${text.slice(0, 80)}\`;
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text: reply };
    yield { type: "block-end", index: 0, block: { type: "text", text: reply } };
    yield { type: "usage", usage: { inputTokens: 5, outputTokens: 5, totalTokens: 10 } };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}

function startLongJob(ctx, agent) {
  let proc;
  const spec = ctx.shell.resolve({
    command: "printf 'JOB_UP\\\\n'; exec sleep 30",
    workdir: agent.session.header.cwd,
    onExpiry: "none",
    sandboxPolicy: { mode: "danger-full-access", workspaceRoot: agent.session.header.cwd },
  });
  const id = ctx.jobs.start({
    kind: "bash",
    label: "recovery fixture background job",
    owner: agent.id,
    output: ["stdout", "stderr"].map((channel) => ({
      channel,
      read: (fromByte) =>
        proc === undefined
          ? { text: "", nextOffset: fromByte, lossy: false }
          : proc.observed[channel].readFrom(fromByte),
    })),
    run() {
      const abort = new AbortController();
      const done = (async () => {
        try {
          proc = await ctx.shell.execute({ ...spec, signal: abort.signal });
          if (abort.signal.aborted) proc.kill();
          await proc.done;
          return { status: proc.status === "killed" ? "killed" : "completed", detail: "done" };
        } catch (error) {
          return { status: abort.signal.aborted ? "killed" : "failed", detail: String(error) };
        }
      })();
      return {
        done,
        cancel(reason) {
          if (abort.signal.aborted) return;
          abort.abort(reason);
          proc?.kill();
        },
      };
    },
  });
  writeFileSync(join(agent.session.header.cwd, "fixture-job.id"), id, "utf8");
  console.log(\`[metis-recovery-fixture] job started \${id}\`);
}

export const inject = ["llm", "shell", "jobs"];

export function apply(ctx) {
  ctx.llm.registerAdapter([provider], new RecoveryAdapter());
  ctx.on("agent/created", ({ agent }) => {
    agent.model.select({ provider, model });
    let jobStarted = false;
    agent.ctx.on("session/event", (_session, event) => {
      if (jobStarted || event.type !== "user/message" || !Array.isArray(event.data?.content)) return;
      const text = event.data.content
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .join("\\n");
      if (!text.includes(holdMarker)) return;
      jobStarted = true;
      Promise.resolve().then(() => startLongJob(ctx, agent)).catch((err) => {
        console.error(\`[metis-recovery-fixture] job error: \${String(err)}\`);
      });
    });
  }, { global: true });
}
`;
}

async function createRecoveryFixturePatch(t) {
  const dir = await mkdtemp(join(tmpdir(), "metis-recovery-fixture-"));
  registerCleanup(t, () => rm(dir, { recursive: true, force: true }));
  const fixturePath = join(dir, "fixture.mjs");
  await writeFile(fixturePath, recoveryFixtureSource(), "utf8");
  return [
    { id: "llm-deepseek", disabled: true },
    { id: "llm-deepseek-account", disabled: true },
    { id: "llm-pi-ai", disabled: true },
    { id: "session-title-llm", disabled: true },
    {
      id: "agent-default-model",
      config: {
        provider: "metis-recovery-provider",
        model: "recovery-model",
      },
    },
    { insert: [{ id: "metis-recovery-test-fixture", name: fixturePath }] },
  ];
}

async function launchHost(t, { stateRoot: existingStateRoot, homePatch }) {
  const ownsStateRoot = existingStateRoot === undefined;
  const stateRoot = existingStateRoot
    ?? (await mkdtemp(join(tmpdir(), "metis-upgrade-host-")));
  const home = join(stateRoot, "host");
  await mkdir(home, { recursive: true });
  if (homePatch !== undefined) {
    await writeFile(
      join(home, "cordis.patch.yml"),
      JSON.stringify(homePatch),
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

  const started = await Promise.race([
    ready,
    exited.then((status) => ({ status })),
  ]);
  assert.ok(
    started.webUrl,
    `host exited before ready: ${JSON.stringify(started)}\n${logs}`,
  );
  return {
    child,
    exited,
    home,
    stateRoot,
    webUrl: started.webUrl,
    authUrl: started.authUrl,
    logs: () => logs,
  };
}

async function shutdownHost(host) {
  host.child.stdin.write("METIS_SHUTDOWN\n");
  const status = await host.exited;
  assert.deepEqual(status, { code: 0, signal: null }, host.logs());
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

async function postRpcArgs(webUrl, cookie, method, args = {}) {
  const rpcId = `metis-upgrade-test:${method}:${nextRpcId++}`;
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
      payload: { args },
    }),
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(response.status, 200);
  const envelope = await response.json();
  assert.equal(envelope.type, "server-response");
  assert.equal(envelope.rpcId, rpcId);
  return envelope;
}

async function postRpc(webUrl, cookie, method, request) {
  return postRpcArgs(webUrl, cookie, method, { request });
}

async function waitFor(
  predicate,
  { timeoutMs = 15_000, intervalMs = 50, label = "condition" } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(intervalMs);
  }
  throw new Error(
    `Timed out waiting for ${label}${lastError ? `: ${String(lastError)}` : ""}`,
  );
}

async function readSessionEvents(webUrl, cookie, sessionId) {
  const res = await postRpc(webUrl, cookie, "session/events", {
    address: { kind: "session", sessionId },
  });
  assert.equal(res.result.ok, true, JSON.stringify(res));
  return res.result.value.records.map((record) => record.event);
}

async function startInProcessHost(t) {
  const stateRoot = await mkdtemp(
    join(tmpdir(), "metis-host-control-inproc-"),
  );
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
          name: "metis-host-control-test",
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

  const profile = loadProfileDirectory("dsh", profileDir, installAnchor);
  reportSkippedBundles("dsh", profile);
  assert.equal(profile.skippedBundles.length, 0);

  const resolution = await createRuntimeResolution({
    installAnchor,
    profile,
  });

  const profileContext = {
    name: "metis-host-control-test",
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
    try {
      await ctx.fiber.dispose();
    } finally {
      if (prevDshHome === undefined) {
        delete process.env.DSH_HOME;
      } else {
        process.env.DSH_HOME = prevDshHome;
      }
      await rm(canonicalStateRoot, { recursive: true, force: true });
    }
  });

  const webUrl = new URL("/", ctx.webServer.getOrigin()).href;
  const connectUrl = new URL("/connect", webUrl);
  const authUrl = ctx.connection.authenticatedUrl(connectUrl.href);
  const cookie = await authenticate(authUrl);

  return {
    ctx,
    stateRoot: canonicalStateRoot,
    webUrl,
    cookie,
  };
}

// =============================================================================
// 1. metis/hostActivity reports verifying deliveries & rejects non-owner
// =============================================================================

test(
  "metis/hostActivity and metis/prepareRestart enforce owner principal and report active verifying deliveries",
  { timeout: 60_000 },
  async (t) => {
    const { ctx, webUrl, cookie } = await startInProcessHost(t);

    // Non-owner principal must be rejected with metis/forbidden.
    const agentControl = ctx
      .extend({ invocation: { peer: { principal: { kind: "agent" } } } })
      .get("metisHostControl");
    assert.throws(
      () => agentControl.hostActivity(),
      (error) =>
        error instanceof RemoteError
        && error.code === "metis/forbidden",
    );
    await assert.rejects(
      () => agentControl.prepareRestart({ reason: "unauthorized" }),
      (error) =>
        error instanceof RemoteError
        && error.code === "metis/forbidden",
    );

    // Owner RPC works and sees in-flight WorkEngine verifications.
    const verifyDir = await mkdtemp(join(tmpdir(), "metis-verify-space-"));
    registerCleanup(t, () => rm(verifyDir, { recursive: true, force: true }));
    const engine = ctx.metisWork.engine;
    const space = await engine.resolveSpace({ path: verifyDir });
    const item = engine.createItem({
      spaceId: space.id,
      title: "Verifying task visible in hostActivity",
      verification: {
        kind: "command",
        run: "node -e \"setTimeout(() => {}, 10000)\"",
      },
      principal: "owner",
      approve: true,
    });
    engine.startItem(item.id, { actor: "owner" });

    const abortController = new AbortController();
    const deliverPromise = engine.deliverItem(item.id, {
      actor: "owner",
      summary: "Long running verification",
      howToExperience: "Check hostActivity",
      signal: abortController.signal,
    });

    try {
      const activity = await waitFor(
        async () => {
          const res = await postRpcArgs(
            webUrl,
            cookie,
            "metis/hostActivity",
            {},
          );
          assert.equal(res.result.ok, true);
          if (res.result.value.verifyingDeliveries.length > 0) {
            return res.result.value;
          }
          return null;
        },
        { label: "verifying delivery in hostActivity" },
      );

      assert.equal(activity.verifyingDeliveries.length, 1);
      assert.equal(activity.verifyingDeliveries[0].itemId, item.id);
      assert.ok(Array.isArray(activity.runningSessions));
      assert.ok(Array.isArray(activity.pendingInputs));
      assert.ok(Array.isArray(activity.runningJobs));
      assert.equal(typeof activity.queuedPromptCount, "number");
    } finally {
      abortController.abort(new Error("test cleanup"));
      await deliverPromise;
    }
  },
);

// =============================================================================
// 2. metis/prepareRestart -> restart -> auto-resume with notice & queued prompt -> no loop on second restart
// =============================================================================

test(
  "metis/prepareRestart captures active session, jobs, and queued prompts; restart resumes once with notice and preserves queue without looping",
  { timeout: 60_000 },
  async (t) => {
    const homePatch = await createRecoveryFixturePatch(t);
    const stateRoot = await mkdtemp(join(tmpdir(), "metis-upgrade-cycle-"));
    registerCleanup(t, () => rm(stateRoot, { recursive: true, force: true }));

    const projectDir = join(stateRoot, "workspace");
    await mkdir(projectDir, { recursive: true });

    // --- Boot Host #1 ---
    const host1 = await launchHost(t, { stateRoot, homePatch });
    const cookie1 = await authenticate(host1.authUrl);

    const created = await postRpc(host1.webUrl, cookie1, "session/create", {
      cwd: projectDir,
    });
    assert.equal(created.result.ok, true, JSON.stringify(created));
    const sessionId = created.result.value.sessionId;

    // Start a held turn that also spawns a background bash job.
    const firstPrompt = await postRpc(
      host1.webUrl,
      cookie1,
      "session/prompt",
      {
        sessionId,
        requestId: "req-hold-1",
        mode: "queue",
        content: [
          { type: "text", text: "METIS_HOLD_TURN start long task" },
        ],
      },
    );
    assert.equal(firstPrompt.result.ok, true, JSON.stringify(firstPrompt));

    // Wait for the turn to be running and background job to be registered.
    await waitFor(
      async () => {
        const res = await postRpcArgs(
          host1.webUrl,
          cookie1,
          "metis/hostActivity",
          {},
        );
        if (!res.result.ok) return null;
        const val = res.result.value;
        const hasSession = val.runningSessions.some(
          (s) => s.sessionId === sessionId,
        );
        const hasJob = val.runningJobs.some(
          (j) => j.owner === sessionId,
        );
        return hasSession && hasJob ? val : null;
      },
      { label: "running session and background job in hostActivity" },
    );

    // Queue a follow-up user prompt while the turn is still running.
    const queuedText = "Continue with follow-up verification step";
    const queuedPromptRes = await postRpc(
      host1.webUrl,
      cookie1,
      "session/prompt",
      {
        sessionId,
        requestId: "req-queued-2",
        mode: "queue",
        content: [{ type: "text", text: queuedText }],
      },
    );
    assert.equal(
      queuedPromptRes.result.ok,
      true,
      JSON.stringify(queuedPromptRes),
    );

    // Confirm hostActivity sees running session, queued prompt, and running job.
    const activity = await waitFor(
      async () => {
        const res = await postRpcArgs(
          host1.webUrl,
          cookie1,
          "metis/hostActivity",
          {},
        );
        if (!res.result.ok) return null;
        const val = res.result.value;
        return val.queuedPromptCount >= 1 ? val : null;
      },
      { label: "queued prompt in hostActivity" },
    );
    assert.equal(activity.runningSessions.length, 1);
    assert.equal(activity.runningSessions[0].sessionId, sessionId);
    assert.equal(activity.queuedPromptCount, 1);
    assert.ok(activity.runningJobs.some((j) => j.owner === sessionId));

    // Call metis/prepareRestart to write atomic snapshot.
    const prepared = await postRpc(
      host1.webUrl,
      cookie1,
      "metis/prepareRestart",
      {
        oldBuildSha: "111aaaa",
        targetBuildSha: "222bbbb",
        reason: "upgrade",
      },
    );
    assert.equal(prepared.result.ok, true, JSON.stringify(prepared));
    const prepVal = prepared.result.value;
    assert.equal(
      prepVal.path,
      restartRecoveryPath(await realpath(stateRoot)),
    );
    assert.equal(prepVal.sessionCount, 1);
    assert.ok(prepVal.token.length > 0);
    assert.ok(prepVal.capturedAt.length > 0);

    // Verify snapshot file contents and permissions before restart.
    const snapshotRaw = await readFile(prepVal.path, "utf8");
    const snapshot = JSON.parse(snapshotRaw);
    assert.equal(snapshot.version, 1);
    assert.equal(snapshot.token, prepVal.token);
    assert.equal(snapshot.oldBuildSha, "111aaaa");
    assert.equal(snapshot.targetBuildSha, "222bbbb");
    assert.equal(snapshot.reason, "upgrade");
    assert.equal(snapshot.sessions.length, 1);
    assert.equal(snapshot.sessions[0].sessionId, sessionId);
    assert.equal(snapshot.sessions[0].wasRunning, true);
    assert.equal(snapshot.sessions[0].queuedPrompts.length, 1);
    assert.equal(snapshot.sessions[0].queuedPrompts[0].text, queuedText);
    assert.ok(snapshot.sessions[0].runningJobs.length >= 1);
    if (process.platform !== "win32") {
      const st = await stat(prepVal.path);
      assert.equal(st.mode & 0o777, 0o600);
    }

    // Shut down Host #1 cleanly.
    await shutdownHost(host1);

    // --- Boot Host #2 (should consume snapshot & auto-resume) ---
    const host2 = await launchHost(t, { stateRoot, homePatch });
    const cookie2 = await authenticate(host2.authUrl);

    // Snapshot must already be consumed and deleted before METIS_READY.
    await assert.rejects(() => stat(prepVal.path), { code: "ENOENT" });

    // Wait for both the recovery notice turn and the restored queued user prompt turn to land.
    const eventsAfterRecovery = await waitFor(
      async () => {
        const events = await readSessionEvents(
          host2.webUrl,
          cookie2,
          sessionId,
        );
        const hasNotice = events.some(
          (e) =>
            e.type === "user/message"
            && e.data?.source?.kind === HOST_RESTART_NOTICE_KIND,
        );
        const hasQueuedDelivered = events.some(
          (e) =>
            e.type === "user/message"
            && e.data?.source?.kind === "user"
            && Array.isArray(e.data?.content)
            && e.data.content.some(
              (p) =>
                p.type === "text"
                && p.text.includes(queuedText),
            ),
        );
        const assistantReplies = events.filter(
          (e) => e.type === "assistant/message",
        );
        return hasNotice
            && hasQueuedDelivered
            && assistantReplies.length >= 2
          ? events
          : null;
      },
      { label: "recovery notice and queued prompt completion" },
    );

    const notices = eventsAfterRecovery.filter(
      (e) =>
        e.type === "user/message"
        && e.data?.source?.kind === HOST_RESTART_NOTICE_KIND,
    );
    assert.equal(notices.length, 1);
    const noticeMsg = notices[0].data;
    assert.equal(noticeMsg.source.form, "notice");
    assert.equal(typeof noticeMsg.source.summary, "string");
    assert.ok(noticeMsg.source.summary.length > 0);
    assert.ok(noticeMsg.source.summary.length <= NOTICE_SUMMARY_MAX_CHARS);
    const noticeBody = noticeMsg.content
      .filter((p) => p.type === "text")
      .map((p) => p.text)
      .join("\n");
    assert.ok(noticeBody.includes("111aaaa -> 222bbbb"), noticeBody);
    assert.ok(
      noticeBody.includes("recovery fixture background job"),
      noticeBody,
    );
    assert.ok(
      noticeBody.includes("1 queued for subsequent turns"),
      noticeBody,
    );

    // Verify the notice ran BEFORE the restored queued user prompt.
    const queuedEvent = eventsAfterRecovery.find(
      (e) =>
        e.type === "user/message"
        && e.data?.source?.kind === "user"
        && e.data.content.some(
          (p) => p.type === "text" && p.text.includes(queuedText),
        ),
    );
    assert.ok(queuedEvent);
    assert.ok(notices[0].seq < queuedEvent.seq);

    // Shut down Host #2 WITHOUT calling prepareRestart.
    await shutdownHost(host2);

    // --- Boot Host #3 (normal restart must NOT re-trigger recovery) ---
    const host3 = await launchHost(t, { stateRoot, homePatch });
    const cookie3 = await authenticate(host3.authUrl);

    // Give a brief moment and verify no extra restart notice was appended and no session is running.
    await delay(250);
    const activity3 = await postRpcArgs(
      host3.webUrl,
      cookie3,
      "metis/hostActivity",
      {},
    );
    assert.equal(activity3.result.ok, true);
    assert.equal(activity3.result.value.runningSessions.length, 0);

    const eventsAfterNormalRestart = await readSessionEvents(
      host3.webUrl,
      cookie3,
      sessionId,
    );
    const noticesAfterNormalRestart = eventsAfterNormalRestart.filter(
      (e) =>
        e.type === "user/message"
        && e.data?.source?.kind === HOST_RESTART_NOTICE_KIND,
    );
    assert.equal(noticesAfterNormalRestart.length, 1);

    await shutdownHost(host3);
  },
);

// =============================================================================
// 3. Expired TTL snapshot is discarded without resuming
// =============================================================================

test(
  "expired restart-recovery.json is deleted on startup without resuming sessions",
  { timeout: 60_000 },
  async (t) => {
    const homePatch = await createRecoveryFixturePatch(t);
    const stateRoot = await mkdtemp(
      join(tmpdir(), "metis-upgrade-expired-"),
    );
    registerCleanup(t, () => rm(stateRoot, { recursive: true, force: true }));

    const projectDir = join(stateRoot, "workspace");
    await mkdir(projectDir, { recursive: true });

    // Create a persisted session on Host #1, then shut it down cleanly.
    const host1 = await launchHost(t, { stateRoot, homePatch });
    const cookie1 = await authenticate(host1.authUrl);
    const created = await postRpc(host1.webUrl, cookie1, "session/create", {
      cwd: projectDir,
    });
    assert.equal(created.result.ok, true);
    const sessionId = created.result.value.sessionId;
    await shutdownHost(host1);

    // Write an already-expired restart-recovery.json.
    const recoveryPath = restartRecoveryPath(stateRoot);
    const expiredSnapshot = {
      version: 1,
      token: "expired-token-123",
      createdAt: "2020-01-01T00:00:00.000Z",
      expiresAt: "2020-01-01T00:10:00.000Z",
      oldBuildSha: "oldsha",
      targetBuildSha: "newsha",
      reason: "stale",
      sessions: [
        {
          sessionId,
          cwd: projectDir,
          wasRunning: true,
          queuedPrompts: [],
          pendingInputs: [],
          runningJobs: [],
        },
      ],
    };
    await writeFile(
      recoveryPath,
      `${JSON.stringify(expiredSnapshot, null, 2)}\n`,
      "utf8",
    );

    // Boot Host #2: expired file must be consumed & deleted without resuming the session.
    const host2 = await launchHost(t, { stateRoot, homePatch });
    const cookie2 = await authenticate(host2.authUrl);

    await assert.rejects(() => stat(recoveryPath), { code: "ENOENT" });
    await delay(250);

    const activity = await postRpcArgs(
      host2.webUrl,
      cookie2,
      "metis/hostActivity",
      {},
    );
    assert.equal(activity.result.ok, true, JSON.stringify(activity));
    assert.equal(activity.result.value.runningSessions.length, 0);

    const events = await readSessionEvents(
      host2.webUrl,
      cookie2,
      sessionId,
    );
    assert.equal(
      events.some(
        (e) =>
          e.type === "user/message"
          && e.data?.source?.kind === HOST_RESTART_NOTICE_KIND,
      ),
      false,
    );

    await shutdownHost(host2);
  },
);

// =============================================================================
// 4. Snapshot parsing & replay resilience (content filtering, next-step wording, error isolation)
// =============================================================================

test("consumeRestartRecoverySnapshot filters malformed content blocks and replayRestartRecoverySnapshot reports next-step vs next-turn accurately", async (t) => {
  const stateRoot = await mkdtemp(
    join(tmpdir(), "metis-upgrade-parse-replay-"),
  );
  registerCleanup(t, () => rm(stateRoot, { recursive: true, force: true }));

  const recoveryPath = restartRecoveryPath(stateRoot);
  await mkdir(join(stateRoot, "host"), { recursive: true });
  const rawSnapshot = {
    version: 1,
    token: "unit-token",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    oldBuildSha: "aaa1111",
    targetBuildSha: "bbb2222",
    reason: "upgrade",
    sessions: [
      {
        sessionId: "sess-failing",
        cwd: stateRoot,
        wasRunning: true,
        queuedPrompts: [],
        pendingInputs: [],
        runningJobs: [],
      },
      {
        sessionId: "sess-ok",
        cwd: stateRoot,
        wasRunning: true,
        queuedPrompts: [
          {
            id: "p-step",
            target: "next-step",
            text: "steer fallback",
            sourceKind: "user",
            content: [
              null,
              42,
              "primitive",
              {},
              { type: 123 },
              { type: "" },
              { type: "text", text: "steer now" },
            ],
            source: { kind: "user" },
          },
          {
            id: "p-turn",
            target: "next-turn",
            text: "fallback turn text",
            sourceKind: "user",
            content: [null, "bad", { missingType: true }],
            source: { kind: "user" },
          },
        ],
        pendingInputs: [],
        runningJobs: [],
      },
    ],
  };
  await writeFile(
    recoveryPath,
    `${JSON.stringify(rawSnapshot, null, 2)}\n`,
    "utf8",
  );

  const consumed = await consumeRestartRecoverySnapshot(stateRoot);
  assert.ok(consumed !== null);
  await assert.rejects(() => stat(recoveryPath), { code: "ENOENT" });

  assert.equal(consumed.sessions.length, 2);
  const okSession = consumed.sessions[1];
  assert.equal(okSession.queuedPrompts.length, 2);
  assert.deepEqual(okSession.queuedPrompts[0].content, [
    { type: "text", text: "steer now" },
  ]);
  assert.deepEqual(okSession.queuedPrompts[1].content, [
    { type: "text", text: "fallback turn text" },
  ]);

  const followups = [];
  const appended = [];
  const fakeCtx = {
    get(name) {
      if (name !== "sessionController") return undefined;
      return {
        async resolveAgent(id) {
          if (id === "sess-failing") {
            throw new Error("boom");
          }
          return {
            agent: {
              id,
              inbox: {
                nextStep: [],
                nextTurn: [],
                append(target, message) {
                  appended.push({ target, message });
                },
              },
              followup(message) {
                followups.push(message);
              },
            },
          };
        },
      };
    },
  };

  const outcome = await replayRestartRecoverySnapshot(fakeCtx, consumed);
  assert.equal(outcome.consumed, true);
  assert.deepEqual(outcome.failedSessionIds, ["sess-failing"]);
  assert.deepEqual(outcome.recoveredSessionIds, ["sess-ok"]);

  assert.equal(followups.length, 1);
  const body = followups[0].content[0].text;
  assert.ok(body.includes("1 queued for the next step of this turn"), body);
  assert.ok(body.includes("1 queued for subsequent turns"), body);
  assert.equal(body.includes("after this recovery turn"), false, body);

  assert.equal(appended.length, 2);
  assert.equal(appended[0].target, "next-step");
  assert.deepEqual(appended[0].message.content, [
    { type: "text", text: "steer now" },
  ]);
  assert.equal(appended[1].target, "next-turn");
  assert.deepEqual(appended[1].message.content, [
    { type: "text", text: "fallback turn text" },
  ]);
});
