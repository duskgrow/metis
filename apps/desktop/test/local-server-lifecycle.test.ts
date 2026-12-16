import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PrivateLocalServerManager } from "../dist/main.js";

const FAKE_SERVER = `
import { appendFileSync } from "node:fs";
const logFile = process.env.FAKE_SERVER_LOG;
if (logFile) appendFileSync(logFile, "boot " + String(process.pid) + "\\n");
console.log("[metis-server] booting fake");
console.log(
  "ENV:" +
  [process.env.METIS_HUB_URL, process.env.METIS_HUB_TOKEN, process.env.METIS_NODE_ID, process.env.METIS_BIND_PORT, process.env.METIS_NODE_KIND, process.env.METIS_HUB_HOST]
    .map((value) => value ?? "")
    .join("|")
);
setTimeout(() => {
  console.log("[metis-server] listening: http://127.0.0.1:4321");
}, Number(process.env.FAKE_SERVER_DELAY_MS ?? "30"));
process.on("SIGTERM", () => process.exit(0));
`;

test("PrivateLocalServerManager start is idempotent, stop cancels startup, and strips leaked Hub/node env", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-local-lifecycle-"));
  const scriptPath = join(dir, "fake-server.mjs");
  const logFile = join(dir, "spawns.log");
  writeFileSync(scriptPath, FAKE_SERVER, "utf8");
  const previousEnv = {
    hubUrl: process.env.METIS_HUB_URL,
    hubToken: process.env.METIS_HUB_TOKEN,
    hubHost: process.env.METIS_HUB_HOST,
    nodeId: process.env.METIS_NODE_ID,
    nodeKind: process.env.METIS_NODE_KIND,
    bindPort: process.env.METIS_BIND_PORT,
    delay: process.env.FAKE_SERVER_DELAY_MS,
    log: process.env.FAKE_SERVER_LOG,
  };
  process.env.METIS_HUB_URL = "http://127.0.0.1:4780";
  process.env.METIS_HUB_TOKEN = "leaked-token";
  process.env.METIS_HUB_HOST = "0.0.0.0";
  process.env.METIS_NODE_ID = "leaked-node";
  process.env.METIS_NODE_KIND = "persistent";
  process.env.METIS_BIND_PORT = "4790";
  process.env.FAKE_SERVER_DELAY_MS = "120";
  process.env.FAKE_SERVER_LOG = logFile;
  const manager = new PrivateLocalServerManager({
    serverBinPath: scriptPath,
    metisHome: dir,
    runtimeExecutable: process.execPath,
    host: "127.0.0.1",
    port: 0,
    startupTimeoutMs: 5_000,
  });
  const states: string[] = [];
  const logs: string[] = [];
  manager.on("state", (state: { phase: string }) => states.push(state.phase));
  manager.on("log", (line: string) => logs.push(line));

  try {
    const first = manager.start();
    const second = manager.start();
    const [a, b] = await Promise.all([first, second]);
    assert.equal(a.phase, "ready");
    assert.equal(b.phase, "ready");
    assert.equal(a.originUrl, "http://127.0.0.1:4321");
    assert.equal(readFileSync(logFile, "utf8").trim().split("\n").length, 1);
    assert.ok(logs.some((line) => line === "ENV:|||||"));
    assert.deepEqual(states, ["starting", "ready"]);

    manager.stop();
    assert.equal(manager.getState().phase, "stopped");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(manager.getState().phase, "stopped");

    // A stop during startup cancels cleanly without letting stale exit events
    // overwrite the stopped state or schedule a phantom error.
    process.env.FAKE_SERVER_DELAY_MS = "400";
    const starting = manager.start();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(manager.getState().phase, "starting");
    manager.stop();
    const stopped = await starting;
    assert.equal(stopped.phase, "stopped");
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(manager.getState().phase, "stopped");

    process.env.FAKE_SERVER_DELAY_MS = "30";
    const restarted = await manager.start();
    assert.equal(restarted.phase, "ready");
    manager.stop();

    // A synchronous stop from a state listener must cancel the same start
    // without leaking the already-spawned child process.
    const racing = new PrivateLocalServerManager({
      serverBinPath: scriptPath,
      metisHome: dir,
      runtimeExecutable: process.execPath,
      host: "127.0.0.1",
      port: 0,
      startupTimeoutMs: 5_000,
    });
    racing.on("state", (state: { phase: string }) => {
      if (state.phase === "starting") racing.stop();
    });
    const raced = await racing.start();
    assert.equal(raced.phase, "stopped");
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(racing.getState().phase, "stopped");
  } finally {
    manager.stop();
    for (const [key, value] of Object.entries({
      METIS_HUB_URL: previousEnv.hubUrl,
      METIS_HUB_TOKEN: previousEnv.hubToken,
      METIS_HUB_HOST: previousEnv.hubHost,
      METIS_NODE_ID: previousEnv.nodeId,
      METIS_NODE_KIND: previousEnv.nodeKind,
      METIS_BIND_PORT: previousEnv.bindPort,
      FAKE_SERVER_DELAY_MS: previousEnv.delay,
      FAKE_SERVER_LOG: previousEnv.log,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
    rmSync(dir, { recursive: true, force: true });
  }
});
