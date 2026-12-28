import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { NodeDescriptor } from "@metis/protocol";
import { safeRemoveTree } from "../../../scripts/safe-rm.mjs";
import {
  DesktopConfigStore,
  PrivateLocalServerManager,
  acquireDesktopSingleInstanceLock,
  buildDesktopNodeList,
  localServerPresencePath,
  probeLocalPersistentServer,
  resolveLocalProbeHost,
  waitWithTimeout,
} from "../dist/main.js";

async function startMockHealthServer(
  handler: (
    reqUrl: string | undefined,
  ) => { readonly status: number; readonly body: unknown } | Promise<{ readonly status: number; readonly body: unknown }>,
): Promise<{ readonly server: Server; readonly port: number }> {
  const server = createServer(async (req, res) => {
    const result = await handler(req.url);
    res.writeHead(result.status, {
      "content-type": "application/json; charset=utf-8",
    });
    res.end(
      typeof result.body === "string"
        ? result.body
        : JSON.stringify(result.body),
    );
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const port = (server.address() as AddressInfo).port;
  return { server, port };
}

function writePresence(
  metisHome: string,
  payload: Record<string, unknown>,
): string {
  const filePath = localServerPresencePath(metisHome);
  mkdirSync(join(metisHome, "host"), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return filePath;
}

const FAKE_EMBEDDED_SERVER = `
import { appendFileSync } from "node:fs";
const logFile = process.env.FAKE_REUSE_LOG;
process.on("SIGTERM", () => {
  const delay = Number(process.env.FAKE_SIGTERM_DELAY_MS ?? "0");
  if (process.env.FAKE_IGNORE_SIGTERM === "1") return;
  setTimeout(() => {
    if (logFile) appendFileSync(logFile, "exit " + String(process.pid) + "\\n");
    process.exit(0);
  }, delay);
});
if (logFile) appendFileSync(logFile, "spawn " + String(process.pid) + "\\n");
console.log("[metis-server] listening: http://127.0.0.1:44123");
setInterval(() => {}, 10_000);
`;

test("probeLocalPersistentServer detects healthy live persistent server and rejects dead/unhealthy/missing records", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-probe-local-"));
  const { server: healthyServer, port: healthyPort } =
    await startMockHealthServer((url) => {
      if (url === "/metis/health") {
        return {
          status: 200,
          body: {
            ok: true,
            nodeId: "workstation-1",
            name: "Workstation 1",
            platform: process.platform,
            metisVersion: "0.2.0",
            dshVersion: "0.2.2-rc.5",
            uptimeSec: 42,
          },
        };
      }
      return { status: 404, body: { ok: false } };
    });

  const { server: unhealthyServer, port: unhealthyPort } =
    await startMockHealthServer(() => ({
      status: 503,
      body: { ok: false },
    }));

  try {
    assert.equal(resolveLocalProbeHost(undefined), "127.0.0.1");
    assert.equal(resolveLocalProbeHost("0.0.0.0"), "127.0.0.1");
    assert.equal(resolveLocalProbeHost("::"), "127.0.0.1");
    assert.equal(resolveLocalProbeHost("localhost"), "localhost");
    assert.equal(resolveLocalProbeHost("::1"), "[::1]");
    assert.equal(resolveLocalProbeHost("[::1]"), "[::1]");

    // 1. Missing server.json -> undefined
    assert.equal(
      await probeLocalPersistentServer({ metisHome: dir }),
      undefined,
    );

    // 2. Live healthy persistent server -> reused
    writePresence(dir, {
      nodeId: "workstation-1",
      pid: 98_765,
      port: healthyPort,
      kind: "persistent",
      ownerDeviceId: null,
      hubUrl: "https://hub.example.com",
      version: "0.2.0",
      startedAt: new Date().toISOString(),
    });
    const probed = await probeLocalPersistentServer({
      metisHome: dir,
      currentPid: 11_111,
      isPidAlive: (pid) => pid === 98_765,
    });
    assert.deepEqual(probed, {
      nodeId: "workstation-1",
      name: "Workstation 1",
      pid: 98_765,
      port: healthyPort,
      kind: "persistent",
      originUrl: `http://127.0.0.1:${String(healthyPort)}`,
      hubUrl: "https://hub.example.com",
      version: "0.2.0",
    });

    // 3. Dead PID -> undefined (stale server.json ignored)
    assert.equal(
      await probeLocalPersistentServer({
        metisHome: dir,
        currentPid: 11_111,
        isPidAlive: () => false,
      }),
      undefined,
    );

    // 4. Same PID as current process -> undefined
    assert.equal(
      await probeLocalPersistentServer({
        metisHome: dir,
        currentPid: 98_765,
        isPidAlive: () => true,
      }),
      undefined,
    );

    // 5. Unhealthy /metis/health -> undefined
    writePresence(dir, {
      nodeId: "workstation-1",
      pid: 98_765,
      port: unhealthyPort,
      kind: "persistent",
      ownerDeviceId: null,
      hubUrl: null,
    });
    assert.equal(
      await probeLocalPersistentServer({
        metisHome: dir,
        currentPid: 11_111,
        isPidAlive: () => true,
      }),
      undefined,
    );

    // 6. Malformed port -> undefined
    writePresence(dir, {
      nodeId: "workstation-1",
      pid: 98_765,
      port: 70_000,
      kind: "persistent",
      ownerDeviceId: null,
      hubUrl: null,
    });
    assert.equal(
      await probeLocalPersistentServer({
        metisHome: dir,
        currentPid: 11_111,
        isPidAlive: () => true,
      }),
      undefined,
    );
  } finally {
    healthyServer.close();
    unhealthyServer.close();
    safeRemoveTree(dir);
  }
});

test("PrivateLocalServerManager reuses live external server without spawning or touching server.json, and falls back when external server stops", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-reuse-mgr-"));
  const scriptPath = join(dir, "fake-embedded.mjs");
  const logFile = join(dir, "spawns.log");
  writeFileSync(scriptPath, FAKE_EMBEDDED_SERVER, "utf8");

  const { server: serverA, port: portA } = await startMockHealthServer(() => ({
    status: 200,
    body: { ok: true, nodeId: "local-box", name: "Local Box" },
  }));
  const { server: serverB, port: portB } = await startMockHealthServer(() => ({
    status: 200,
    body: { ok: true, nodeId: "local-box", name: "Local Box" },
  }));

  const prevLog = process.env.FAKE_REUSE_LOG;
  process.env.FAKE_REUSE_LOG = logFile;

  const presencePath = writePresence(dir, {
    nodeId: "local-box",
    pid: 42_424,
    port: portA,
    kind: "persistent",
    ownerDeviceId: null,
    hubUrl: null,
    version: "0.2.0",
    startedAt: new Date().toISOString(),
  });
  const initialPresenceRaw = readFileSync(presencePath, "utf8");

  let externalAlive = true;
  const manager = new PrivateLocalServerManager({
    serverBinPath: scriptPath,
    metisHome: dir,
    runtimeExecutable: process.execPath,
    host: "127.0.0.1",
    port: 0,
    startupTimeoutMs: 5_000,
    probeLocalServer: (home) =>
      probeLocalPersistentServer({
        metisHome: home,
        currentPid: 1,
        isPidAlive: () => externalAlive,
      }),
    isPidAlive: () => externalAlive,
  });

  try {
    // 1. Live healthy persistent server -> reused without spawning child
    const reused = await manager.start();
    assert.equal(reused.phase, "ready");
    assert.equal(reused.reusedExternal, true);
    assert.equal(reused.mode, "external-persistent");
    assert.equal(reused.nodeId, "local-box");
    assert.equal(reused.originUrl, `http://127.0.0.1:${String(portA)}`);
    assert.equal(reused.pid, 42_424);
    assert.equal(existsSync(logFile), false, "must not spawn embedded server");

    // 2. stop() and stopAndWait() must NOT delete server.json or kill external process
    await manager.stopAndWait();
    assert.equal(manager.getState().phase, "stopped");
    assert.equal(existsSync(presencePath), true);
    assert.equal(readFileSync(presencePath, "utf8"), initialPresenceRaw);

    // 3. Re-start reuses again, then external server restarts on a new port -> reconnect updates originUrl
    const reusedAgain = await manager.start();
    assert.equal(reusedAgain.originUrl, `http://127.0.0.1:${String(portA)}`);
    writePresence(dir, {
      nodeId: "local-box",
      pid: 55_555,
      port: portB,
      kind: "persistent",
      ownerDeviceId: null,
      hubUrl: null,
      version: "0.2.0",
      startedAt: new Date().toISOString(),
    });
    const reconnected = await manager.reconnect();
    assert.equal(reconnected.phase, "ready");
    assert.equal(reconnected.reusedExternal, true);
    assert.equal(reconnected.originUrl, `http://127.0.0.1:${String(portB)}`);
    assert.equal(reconnected.pid, 55_555);
    assert.equal(existsSync(logFile), false, "still must not spawn embedded server");

    // 4. External server dies -> checkExternalLiveness marks error, and reconnect falls back to embedded spawn
    externalAlive = false;
    const lost = await manager.checkExternalLiveness();
    assert.equal(lost.phase, "error");
    assert.equal(lost.reusedExternal, true);

    const fallback = await manager.reconnect();
    assert.equal(fallback.phase, "ready");
    assert.equal(fallback.reusedExternal, false);
    assert.equal(fallback.mode, "embedded-private");
    assert.equal(fallback.originUrl, "http://127.0.0.1:44123");
    assert.equal(existsSync(logFile), true);
  } finally {
    await manager.stopAndWait();
    serverA.close();
    serverB.close();
    if (prevLog === undefined) delete process.env.FAKE_REUSE_LOG;
    else process.env.FAKE_REUSE_LOG = prevLog;
    safeRemoveTree(dir);
  }
});

test("PrivateLocalServerManager refuses to spawn embedded server while recorded local server pid is alive but unhealthy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-refuse-spawn-"));
  const scriptPath = join(dir, "fake-embedded.mjs");
  const logFile = join(dir, "spawns.log");
  writeFileSync(scriptPath, FAKE_EMBEDDED_SERVER, "utf8");

  const prevLog = process.env.FAKE_REUSE_LOG;
  process.env.FAKE_REUSE_LOG = logFile;
  const presencePath = writePresence(dir, {
    nodeId: "local-box",
    pid: 42_424,
    port: 4790,
    kind: "persistent",
    ownerDeviceId: null,
    hubUrl: null,
    version: "0.2.0",
    startedAt: new Date().toISOString(),
  });
  const initialPresenceRaw = readFileSync(presencePath, "utf8");

  let processAlive = true;
  const manager = new PrivateLocalServerManager({
    serverBinPath: scriptPath,
    metisHome: dir,
    runtimeExecutable: process.execPath,
    host: "127.0.0.1",
    port: 0,
    startupTimeoutMs: 5_000,
    // Simulate a transient /metis/health failure from the recorded server.
    probeLocalServer: async () => undefined,
    isPidAlive: () => processAlive,
  });

  try {
    const state = await manager.start();
    assert.equal(state.phase, "error");
    assert.match(state.error ?? "", /alive but did not answer \/metis\/health/u);
    assert.equal(state.pid, 42_424);
    assert.equal(state.nodeId, "local-box");
    assert.equal(existsSync(logFile), false, "must not spawn embedded server");
    assert.equal(
      readFileSync(presencePath, "utf8"),
      initialPresenceRaw,
      "must not clobber live server presence",
    );

    // Once the recorded server is actually gone, retrying falls back to embedded spawn.
    processAlive = false;
    const fallback = await manager.start();
    assert.equal(fallback.phase, "ready");
    assert.equal(fallback.reusedExternal, false);
    assert.equal(fallback.mode, "embedded-private");
    assert.equal(existsSync(logFile), true);
  } finally {
    await manager.stopAndWait();
    if (prevLog === undefined) delete process.env.FAKE_REUSE_LOG;
    else process.env.FAKE_REUSE_LOG = prevLog;
    safeRemoveTree(dir);
  }
});

test("PrivateLocalServerManager stopAndWait and restart wait for old child exit and escalate to SIGKILL on hang", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-stop-wait-"));
  const scriptPath = join(dir, "fake-embedded.mjs");
  const logFile = join(dir, "lifecycle.log");
  writeFileSync(scriptPath, FAKE_EMBEDDED_SERVER, "utf8");

  const prevLog = process.env.FAKE_REUSE_LOG;
  const prevDelay = process.env.FAKE_SIGTERM_DELAY_MS;
  const prevIgnore = process.env.FAKE_IGNORE_SIGTERM;
  process.env.FAKE_REUSE_LOG = logFile;
  process.env.FAKE_SIGTERM_DELAY_MS = "150";
  delete process.env.FAKE_IGNORE_SIGTERM;

  const manager = new PrivateLocalServerManager({
    serverBinPath: scriptPath,
    metisHome: dir,
    runtimeExecutable: process.execPath,
    host: "127.0.0.1",
    port: 0,
    startupTimeoutMs: 5_000,
    stopTimeoutMs: 2_000,
    reuseExternalServer: false,
  });

  try {
    const first = await manager.start();
    assert.equal(first.phase, "ready");
    assert.ok(first.pid);

    // restart() must wait for first child's SIGTERM exit before spawning second child
    const second = await manager.restart();
    assert.equal(second.phase, "ready");
    assert.ok(second.pid);
    assert.notEqual(second.pid, first.pid);

    // Windows has no POSIX signal delivery: child.kill() terminates the process
    // abruptly, so the fake server cannot run its SIGTERM handler and log exit.
    const supportsSignalHandlers = process.platform !== "win32";
    const lines = readFileSync(logFile, "utf8").trim().split(/\r?\n/u);
    assert.deepEqual(
      lines,
      supportsSignalHandlers
        ? [
            `spawn ${String(first.pid)}`,
            `exit ${String(first.pid)}`,
            `spawn ${String(second.pid)}`,
          ]
        : [
            `spawn ${String(first.pid)}`,
            `spawn ${String(second.pid)}`,
          ],
    );

    await manager.stopAndWait();

    // Child that ignores SIGTERM is escalated to SIGKILL within stopTimeoutMs
    process.env.FAKE_IGNORE_SIGTERM = "1";
    const stubborn = await manager.start();
    assert.equal(stubborn.phase, "ready");
    const startedAt = Date.now();
    await manager.stopAndWait(250);
    const elapsed = Date.now() - startedAt;
    if (supportsSignalHandlers) {
      assert.ok(elapsed >= 200, `expected SIGTERM grace wait, got ${String(elapsed)}ms`);
    }
    assert.ok(elapsed < 2_000, `expected bounded SIGKILL escalation, got ${String(elapsed)}ms`);
    assert.equal(manager.getState().phase, "stopped");
  } finally {
    await manager.stopAndWait(500);
    if (prevLog === undefined) delete process.env.FAKE_REUSE_LOG;
    else process.env.FAKE_REUSE_LOG = prevLog;
    if (prevDelay === undefined) delete process.env.FAKE_SIGTERM_DELAY_MS;
    else process.env.FAKE_SIGTERM_DELAY_MS = prevDelay;
    if (prevIgnore === undefined) delete process.env.FAKE_IGNORE_SIGTERM;
    else process.env.FAKE_IGNORE_SIGTERM = prevIgnore;
    safeRemoveTree(dir);
  }
});

test("buildDesktopNodeList deduplicates same-host Hub node when reusing local persistent server while keeping remote Hub nodes", () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-dedup-"));
  try {
    const store = new DesktopConfigStore(join(dir, "desktop-config.json"));
    const config = store.update({
      hubUrl: "https://hub.example.com",
      enableLocalPrivate: true,
      directNodes: [
        { id: "direct-1", name: "LAN Box", url: "http://192.168.1.50:4781" },
      ],
    });
    const hubNodes: NodeDescriptor[] = [
      {
        nodeId: "workstation-1",
        name: "Workstation 1",
        platform: "linux",
        arch: "x64",
        dshVersion: "0.2.2-rc.5",
        metisVersion: "0.2.0",
        tags: ["local"],
        status: "online",
        lastSeenAt: Date.now(),
      },
      {
        nodeId: "lab-gpu",
        name: "Lab GPU",
        platform: "linux",
        arch: "x64",
        dshVersion: "0.2.2-rc.5",
        metisVersion: "0.2.0",
        tags: ["gpu"],
        status: "online",
        lastSeenAt: Date.now(),
      },
    ];

    // 1. Reused external local server matching workstation-1 -> suppresses hub:workstation-1, keeps hub:lab-gpu & direct:direct-1
    const deduped = buildDesktopNodeList({
      config,
      localState: {
        phase: "ready",
        originUrl: "http://127.0.0.1:4790",
        pid: 1234,
        mode: "external-persistent",
        reusedExternal: true,
        nodeId: "workstation-1",
        nodeKind: "persistent",
      },
      hubNodes,
    });
    assert.deepEqual(
      deduped.map((n) => n.id),
      ["local-private", "hub:lab-gpu", "direct:direct-1"],
    );
    assert.deepEqual(deduped[0]?.tags, ["local", "persistent"]);
    assert.equal(deduped[0]?.baseUrl, "http://127.0.0.1:4790");

    // 2. Embedded private server (not reusing external) -> does NOT suppress Hub nodes
    const embedded = buildDesktopNodeList({
      config,
      localState: {
        phase: "ready",
        originUrl: "http://127.0.0.1:41000",
        pid: 5678,
        mode: "embedded-private",
        reusedExternal: false,
      },
      hubNodes,
    });
    assert.deepEqual(
      embedded.map((n) => n.id),
      ["local-private", "hub:workstation-1", "hub:lab-gpu", "direct:direct-1"],
    );
    assert.deepEqual(embedded[0]?.tags, ["local", "private"]);

    // 3. enableLocalPrivate disabled -> hub:workstation-1 remains available
    const disabledLocal = buildDesktopNodeList({
      config: { ...config, enableLocalPrivate: false },
      localState: {
        phase: "ready",
        originUrl: "http://127.0.0.1:4790",
        reusedExternal: true,
        nodeId: "workstation-1",
      },
      hubNodes,
    });
    assert.deepEqual(
      disabledLocal.map((n) => n.id),
      ["hub:workstation-1", "hub:lab-gpu", "direct:direct-1"],
    );
  } finally {
    safeRemoveTree(dir);
  }
});

test("acquireDesktopSingleInstanceLock quits duplicate instances, focuses window on second-instance, and honors allow-multi-instance", async () => {
  const listeners = new Map<string, (...args: unknown[]) => void>();
  let quitCalls = 0;
  let restored = 0;
  let shown = 0;
  let focused = 0;

  const mockWindow = {
    isMinimized: () => true,
    restore: () => {
      restored += 1;
    },
    show: () => {
      shown += 1;
    },
    focus: () => {
      focused += 1;
    },
  };

  // 1. Lock acquired -> registers second-instance and focuses existing window
  const ok = acquireDesktopSingleInstanceLock(
    {
      requestSingleInstanceLock: () => true,
      quit: () => {
        quitCalls += 1;
      },
      on: (event, listener) => {
        listeners.set(event, listener);
      },
    },
    () => mockWindow as never,
    {},
  );
  assert.equal(ok, true);
  assert.equal(quitCalls, 0);
  listeners.get("second-instance")?.();
  assert.equal(restored, 1);
  assert.equal(shown, 1);
  assert.equal(focused, 1);

  // 2. Lock denied -> quits immediately
  const denied = acquireDesktopSingleInstanceLock(
    {
      requestSingleInstanceLock: () => false,
      quit: () => {
        quitCalls += 1;
      },
      on: () => {},
    },
    () => undefined,
    {},
  );
  assert.equal(denied, false);
  assert.equal(quitCalls, 1);

  // 3. Explicit multi-instance opt-out skips lock
  let lockRequested = false;
  const bypassed = acquireDesktopSingleInstanceLock(
    {
      requestSingleInstanceLock: () => {
        lockRequested = true;
        return false;
      },
      quit: () => {
        quitCalls += 1;
      },
      on: () => {},
    },
    () => undefined,
    { METIS_DESKTOP_ALLOW_MULTI_INSTANCE: "1" },
  );
  assert.equal(bypassed, true);
  assert.equal(lockRequested, false);

  // 4. waitWithTimeout settles cleanly on fast resolution, rejection, and timeout
  assert.equal(await waitWithTimeout(Promise.resolve("ok"), 200), true);
  assert.equal(
    await waitWithTimeout(Promise.reject(new Error("boom")), 200),
    true,
  );
  assert.equal(
    await waitWithTimeout(new Promise(() => {}), 30),
    false,
  );
});
