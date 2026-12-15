import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadOrCreateNodeIdentity } from "../dist/node-identity.js";
import { startNodeTunnelClient } from "../dist/tunnel.js";

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

test("node identity is generated once and persisted in METIS_HOME", () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-node-identity-"));
  const file = join(dir, "node-identity.json");
  try {
    const first = loadOrCreateNodeIdentity(file);
    const second = loadOrCreateNodeIdentity(file);
    assert.deepEqual(second, first);
    const persisted = JSON.parse(readFileSync(file, "utf8")) as {
      version?: number;
    };
    assert.equal(persisted.version, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a malformed hub URL is reported and retried without an unhandled rejection", async () => {
  const reported: Error[] = [];
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    unhandled.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);

  const client = startNodeTunnelClient({
    hubUrl: "not-a-url",
    register: {
      nodeId: "invalid-url-node",
      name: "Invalid URL Node",
      platform: "linux",
      arch: "x64",
      dshVersion: "0.2.2-rc.5",
      metisVersion: "0.1.0",
    },
    localOrigin: () => undefined,
    onError: (error) => reported.push(error),
  });

  try {
    for (
      let i = 0;
      i < 100 && reported.length === 0 && unhandled.length === 0;
      i++
    ) {
      await sleep(10);
    }
    client.close();
    await sleep(20);
    assert.deepEqual(unhandled, []);
    assert.match(reported[0]?.message ?? "", /Invalid URL/u);
  } finally {
    client.close();
    process.off("unhandledRejection", onUnhandled);
  }
});
