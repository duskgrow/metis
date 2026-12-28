import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { safeRemoveTree } from "../../../scripts/safe-rm.mjs";
import { METIS_VERSION } from "../dist/version.generated.js";
import {
  SERVER_PRESENCE_TMP_FILENAME,
  createSighupShutdownHandler,
  ensureServerPresence,
  removeServerPresence,
  resolveNodeKind,
  resolveServerPresenceConfig,
  serverPresencePath,
  writeServerPresence,
  type ServerPresenceContext,
  type ServerPresenceFile,
} from "../dist/presence.js";

interface FakeContext {
  readonly ctx: ServerPresenceContext;
  readonly disposers: Array<() => void>;
}

/** Mimic the cordis root context: effect setup runs now, disposer on fiber dispose. */
function createFakeContext(webServer?: {
  getOrigin?: () => string;
}): FakeContext {
  const disposers: Array<() => void> = [];
  return {
    ctx: {
      get: (name: string) => (name === "webServer" ? webServer : undefined),
      effect: (setup) => {
        const disposer = setup();
        if (disposer) disposers.push(disposer);
      },
    },
    disposers,
  };
}

function readPresence(metisHome: string): ServerPresenceFile {
  return JSON.parse(
    readFileSync(serverPresencePath(metisHome), "utf8"),
  ) as ServerPresenceFile;
}

test("SIGHUP waits for graceful shutdown before exiting and runs only once", async () => {
  const events: string[] = [];
  const errors: string[] = [];
  const handler = createSighupShutdownHandler(
    async () => {
      events.push("shutdown:start");
      await Promise.resolve();
      events.push("presence:cleanup");
    },
    {
      error: (line) => errors.push(line),
      exit: (code) => events.push(`exit:${code}`),
    },
  );
  await Promise.all([handler(), handler()]);
  assert.deepEqual(events, ["shutdown:start", "presence:cleanup", "exit:0"]);
  assert.deepEqual(errors, []);
});

test("presence file is written on listen with correct fields and no temp residue", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "metis-presence-write-"));
  try {
    const metisHome = join(tempDir, "metis-home");
    const { ctx, disposers } = createFakeContext({
      getOrigin: () => "http://127.0.0.1:4790",
    });

    const written = await ensureServerPresence(metisHome, ctx, {
      nodeId: "test-node",
      kind: "private",
      ownerDeviceId: "dev-1",
      hubUrl: "http://hub.example:4780",
      pid: 4321,
      version: "9.9.9",
      startedAt: "2026-12-15T10:00:00.000Z",
    });

    assert.equal(written, true);
    assert.deepEqual(readPresence(metisHome), {
      nodeId: "test-node",
      pid: 4321,
      host: "127.0.0.1",
      port: 4790,
      kind: "private",
      ownerDeviceId: "dev-1",
      hubUrl: "http://hub.example:4780",
      version: "9.9.9",
      startedAt: "2026-12-15T10:00:00.000Z",
    });
    assert.equal(
      existsSync(join(metisHome, "host", SERVER_PRESENCE_TMP_FILENAME)),
      false,
      "temp file must be renamed away, never left behind",
    );
    assert.equal(disposers.length, 1);
  } finally {
    safeRemoveTree(tempDir);
  }
});

test(
  "presence file uses owner-only permissions on POSIX",
  { skip: process.platform === "win32" },
  () => {
    const tempDir = mkdtempSync(join(tmpdir(), "metis-presence-mode-"));
    try {
      const metisHome = join(tempDir, "metis-home");
      writeServerPresence(metisHome, {
        nodeId: "test-node",
        pid: 4321,
        host: "127.0.0.1",
        port: 4790,
        kind: "private",
        ownerDeviceId: "dev-1",
        hubUrl: null,
        version: "9.9.9",
        startedAt: "2026-12-15T10:00:00.000Z",
      });

      assert.equal(statSync(serverPresencePath(metisHome)).mode & 0o777, 0o600);
    } finally {
      safeRemoveTree(tempDir);
    }
  },
);

test("presence file is removed on graceful dispose and repeated removal is safe", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "metis-presence-dispose-"));
  try {
    const metisHome = join(tempDir, "metis-home");
    const { ctx, disposers } = createFakeContext({
      getOrigin: () => "http://127.0.0.1:4791",
    });

    await ensureServerPresence(metisHome, ctx, {
      nodeId: "test-node",
      startedAt: "2026-12-15T10:00:00.000Z",
    });
    assert.equal(existsSync(serverPresencePath(metisHome)), true);

    for (const dispose of disposers) dispose();
    assert.equal(
      existsSync(serverPresencePath(metisHome)),
      false,
      "graceful dispose must remove the presence file",
    );

    removeServerPresence(metisHome); // idempotent on a missing file
  } finally {
    safeRemoveTree(tempDir);
  }
});

test("kind defaults to persistent and ownerDeviceId is omitted for persistent nodes", () => {
  assert.equal(resolveNodeKind(undefined), "persistent");
  assert.equal(resolveNodeKind("bogus"), "persistent");
  assert.equal(resolveNodeKind("ephemeral"), "ephemeral");

  assert.deepEqual(resolveServerPresenceConfig({}, {}), {
    kind: "persistent",
    ownerDeviceId: null,
    hubUrl: null,
  });
  assert.deepEqual(
    resolveServerPresenceConfig({ ownerDeviceId: "dev-ignored" }, {}),
    { kind: "persistent", ownerDeviceId: null, hubUrl: null },
  );
});

test("kind/owner/hub propagate from explicit options with METIS_* env fallbacks", () => {
  const env = {
    METIS_NODE_KIND: "private",
    METIS_OWNER_DEVICE_ID: "dev-env",
    METIS_HUB_URL: "http://hub-env:4780",
  };

  assert.deepEqual(resolveServerPresenceConfig({}, env), {
    kind: "private",
    ownerDeviceId: "dev-env",
    hubUrl: "http://hub-env:4780",
  });
  assert.deepEqual(
    resolveServerPresenceConfig(
      {
        nodeKind: "ephemeral",
        ownerDeviceId: "dev-opt",
        hubUrl: "http://hub-opt:4780",
      },
      env,
    ),
    {
      kind: "ephemeral",
      ownerDeviceId: "dev-opt",
      hubUrl: "http://hub-opt:4780",
    },
  );
  assert.deepEqual(resolveServerPresenceConfig({ nodeKind: "ephemeral" }, {}), {
    kind: "ephemeral",
    ownerDeviceId: null,
    hubUrl: null,
  });
});

test("stale presence is overwritten atomically once the origin becomes available", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "metis-presence-stale-"));
  try {
    const metisHome = join(tempDir, "metis-home");
    writeServerPresence(metisHome, {
      nodeId: "stale-node",
      pid: 1,
      host: "127.0.0.1",
      port: 1111,
      kind: "persistent",
      ownerDeviceId: null,
      hubUrl: null,
      version: "0.0.0",
      startedAt: "2020-01-01T00:00:00.000Z",
    });

    let polls = 0;
    const { ctx } = createFakeContext({
      getOrigin: () => {
        polls += 1;
        if (polls < 3) {
          throw new Error(
            "webserver: origin read before the listener bound a port",
          );
        }
        return "http://127.0.0.1:5200";
      },
    });

    const written = await ensureServerPresence(metisHome, ctx, {
      nodeId: "fresh-node",
      originTimeoutMs: 1_000,
      originPollMs: 5,
      isProcessAlive: () => false,
    });

    assert.equal(written, true);
    assert.ok(polls >= 3, "presence must wait for the listener to bind");
    const presence = readPresence(metisHome);
    assert.equal(presence.nodeId, "fresh-node");
    assert.equal(presence.host, "127.0.0.1");
    assert.equal(presence.port, 5200, "actual bound port must be recorded");
    assert.equal(presence.kind, "persistent");
    assert.equal(presence.version, METIS_VERSION);
    assert.equal(presence.pid, process.pid);
    assert.match(
      presence.startedAt,
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
    assert.equal(
      existsSync(join(metisHome, "host", SERVER_PRESENCE_TMP_FILENAME)),
      false,
    );
  } finally {
    safeRemoveTree(tempDir);
  }
});

test("presence write refuses to clobber another live server's record", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "metis-presence-conflict-"));
  try {
    const metisHome = join(tempDir, "metis-home");
    const foreign: ServerPresenceFile = {
      nodeId: "persistent-node",
      pid: 11111,
      host: "127.0.0.1",
      port: 4790,
      kind: "persistent",
      ownerDeviceId: null,
      hubUrl: null,
      version: "0.1.0",
      startedAt: "2026-12-28T00:00:00.000Z",
    };
    assert.equal(writeServerPresence(metisHome, foreign), true);

    const livePid = (pid: number) => pid === foreign.pid;
    const refused = writeServerPresence(
      metisHome,
      { ...foreign, nodeId: "embedded-private", pid: 22222, kind: "private" },
      { isProcessAlive: livePid },
    );
    assert.equal(refused, false);
    assert.equal(readPresence(metisHome).nodeId, "persistent-node");
    assert.equal(readPresence(metisHome).pid, foreign.pid);

    const { ctx, disposers } = createFakeContext({
      getOrigin: () => "http://127.0.0.1:5300",
    });
    const written = await ensureServerPresence(metisHome, ctx, {
      nodeId: "embedded-private",
      pid: 22222,
      kind: "private",
      isProcessAlive: livePid,
    });
    assert.equal(written, false);
    assert.equal(disposers.length, 0, "no cleanup should be registered without ownership");
    assert.equal(readPresence(metisHome).nodeId, "persistent-node");
    assert.equal(readPresence(metisHome).pid, foreign.pid);
  } finally {
    safeRemoveTree(tempDir);
  }
});

test("graceful dispose only removes a presence still owned by the disposing process", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "metis-presence-owner-"));
  try {
    const metisHome = join(tempDir, "metis-home");
    const { ctx, disposers } = createFakeContext({
      getOrigin: () => "http://127.0.0.1:5301",
    });
    const firstPid = 11111;
    const secondPid = 22222;
    const written = await ensureServerPresence(metisHome, ctx, {
      nodeId: "embedded-private",
      pid: firstPid,
      kind: "private",
    });
    assert.equal(written, true);
    assert.equal(disposers.length, 1);

    // Another server instance takes over presence while the first is shutting down.
    assert.equal(
      writeServerPresence(
        metisHome,
        {
          nodeId: "persistent-node",
          pid: secondPid,
          host: "127.0.0.1",
          port: 4790,
          kind: "persistent",
          ownerDeviceId: null,
          hubUrl: null,
          version: "0.1.0",
          startedAt: "2026-12-28T00:00:00.000Z",
        },
        { isProcessAlive: () => false },
      ),
      true,
    );

    for (const dispose of disposers) dispose();
    assert.equal(existsSync(serverPresencePath(metisHome)), true);
    assert.equal(readPresence(metisHome).pid, secondPid);
    assert.equal(readPresence(metisHome).nodeId, "persistent-node");

    assert.equal(removeServerPresence(metisHome, firstPid), false);
    assert.equal(existsSync(serverPresencePath(metisHome)), true);
    assert.equal(removeServerPresence(metisHome, secondPid), true);
    assert.equal(existsSync(serverPresencePath(metisHome)), false);
  } finally {
    safeRemoveTree(tempDir);
  }
});

test("no presence file is written when the origin never binds", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "metis-presence-nobind-"));
  try {
    const metisHome = join(tempDir, "metis-home");
    const { ctx, disposers } = createFakeContext({
      getOrigin: () => {
        throw new Error(
          "webserver: origin read before the listener bound a port",
        );
      },
    });

    const written = await ensureServerPresence(metisHome, ctx, {
      nodeId: "test-node",
      originTimeoutMs: 50,
      originPollMs: 5,
    });

    assert.equal(written, false);
    assert.equal(existsSync(serverPresencePath(metisHome)), false);
    assert.equal(
      disposers.length,
      0,
      "nothing to clean up when nothing was written",
    );
  } finally {
    safeRemoveTree(tempDir);
  }
});
