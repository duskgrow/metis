import assert from "node:assert/strict";
import test from "node:test";
import type { ServerPresenceFile } from "@metis/server/dist/presence.js";
import {
  buildBaseSshArgs,
  buildSshExecuteArgs,
  buildSshForwardArgs,
  checksumForAsset,
  connectSshNode,
  probeSshNode,
  recoverSshConnectionFromBookmark,
  releaseTagForVersion,
  resolveReleaseLocation,
  sshControlPath,
  sshDirectNodeId,
  type SshExecResult,
  type SshForwardRequest,
  type SshForwardSession,
  type SshRunner,
} from "../dist/main.js";

const DEVICE = {
  deviceId: "desktop-test",
  deviceLabel: "Test Desktop",
  publicKeyPem:
    "-----BEGIN PUBLIC KEY-----\ntest-key\n-----END PUBLIC KEY-----\n",
};
const CHECKSUM = "a".repeat(64);

function presence(
  kind: ServerPresenceFile["kind"],
  overrides: Partial<ServerPresenceFile> = {},
): ServerPresenceFile {
  return {
    nodeId: `${kind}-node`,
    pid: kind === "persistent" ? 101 : 202,
    port: kind === "persistent" ? 4790 : 4791,
    kind,
    ownerDeviceId: kind === "persistent" ? null : DEVICE.deviceId,
    hubUrl: null,
    version: "0.1.0",
    startedAt: "2026-12-15T00:00:00.000Z",
    ...overrides,
  };
}

function result(code: number | null, stdout = "", stderr = ""): SshExecResult {
  return { code, stdout, stderr, signal: null };
}

interface FakeState {
  persistent?: unknown;
  own?: unknown;
  persistentAlive?: boolean;
  ownAlive?: boolean;
  healthy?: boolean;
  devices?: unknown;
  cached?: boolean;
  remotePort?: number;
  remoteUname?: string;
}

class FakeRunner implements SshRunner {
  readonly commands: string[] = [];
  readonly forwards: SshForwardRequest[] = [];
  readonly state: FakeState;
  closed = false;

  constructor(state: FakeState = {}) {
    this.state = state;
  }

  async execute(command: string): Promise<SshExecResult> {
    this.commands.push(command);
    if (command.includes('cat "$HOME/.metis/host/server.json"')) {
      return this.state.persistent === undefined
        ? result(44)
        : result(0, JSON.stringify(this.state.persistent));
    }
    if (
      command.includes(
        `cat "$HOME/.metis/nodes/ssh-${DEVICE.deviceId}/host/server.json"`,
      )
    ) {
      return this.state.own === undefined
        ? result(44)
        : result(0, JSON.stringify(this.state.own));
    }
    if (command.includes('cat "$HOME/.metis/authorized_devices.json"')) {
      return this.state.devices === undefined
        ? result(44)
        : result(0, JSON.stringify(this.state.devices));
    }
    if (command.startsWith("kill -0 ")) {
      const pid = Number(command.match(/^kill -0 (\d+)/u)?.[1]);
      const persistentPid =
        typeof this.state.persistent === "object" &&
        this.state.persistent !== null
          ? (this.state.persistent as ServerPresenceFile).pid
          : 101;
      const alive =
        pid === persistentPid
          ? this.state.persistentAlive
          : this.state.ownAlive;
      return result(alive ? 0 : 1);
    }
    if (command.includes("/metis/health")) {
      return result(this.state.healthy ? 0 : 1);
    }
    if (command === "uname -s && uname -m") {
      return result(0, this.state.remoteUname ?? "Linux\nx86_64\n");
    }
    if (command.startsWith("test -x ")) {
      return result(this.state.cached ? 0 : 1);
    }
    if (command.includes("SHA256SUMS")) {
      return result(0, `${CHECKSUM}  metis-host-linux-x64.tar.gz\n`);
    }
    if (command.includes("archive.tar.gz") && command.includes("sha256sum")) {
      return result(0);
    }
    if (
      command.includes("authorized_devices.json") &&
      command.includes("printf")
    ) {
      return result(0);
    }
    if (command.includes("/runtime/node") && command.includes("createServer")) {
      return result(0, `${this.state.remotePort ?? 45_678}\n`);
    }
    throw new Error(`Unexpected fake SSH command: ${command}`);
  }

  openForward(request: SshForwardRequest): SshForwardSession {
    this.forwards.push(request);
    if (request.remoteCommand) {
      this.state.own = presence("ephemeral", {
        nodeId: "fresh-ephemeral",
        pid: 303,
        port: request.remotePort,
      });
      this.state.ownAlive = true;
    }
    return {
      exited: new Promise(() => {}),
      close: () => {
        this.closed = true;
      },
    };
  }
}

function authorizedDevices(publicKeyPem = DEVICE.publicKeyPem): unknown {
  return {
    version: 1,
    devices: [
      {
        deviceId: DEVICE.deviceId,
        label: DEVICE.deviceLabel,
        publicKeyPem,
        addedAt: 1,
      },
    ],
  };
}

test("probe reuses a live healthy persistent node only when this device key is authorized", async () => {
  const runner = new FakeRunner({
    persistent: presence("persistent"),
    persistentAlive: true,
    healthy: true,
    devices: authorizedDevices(),
  });
  assert.deepEqual(await probeSshNode({ runner, device: DEVICE }), {
    action: "reuse",
    kind: "persistent",
    nodeId: "persistent-node",
    remotePort: 4790,
  });
  assert.equal(
    runner.commands.some((command) => command.includes("nodes/ssh-")),
    false,
    "an authorized persistent node short-circuits the rest of probing",
  );
});

test("probe falls through an unauthorized persistent node and recovers this device's live ephemeral node", async () => {
  const runner = new FakeRunner({
    persistent: presence("persistent"),
    persistentAlive: true,
    healthy: true,
    devices: authorizedDevices(
      "-----BEGIN PUBLIC KEY-----\nother\n-----END PUBLIC KEY-----\n",
    ),
    own: presence("ephemeral"),
    ownAlive: true,
  });
  assert.deepEqual(await probeSshNode({ runner, device: DEVICE }), {
    action: "recover",
    kind: "ephemeral",
    nodeId: "ephemeral-node",
    remotePort: 4791,
  });
});

test("probe bootstraps after a live unauthorized persistent node when no own ephemeral exists", async () => {
  const runner = new FakeRunner({
    persistent: presence("persistent"),
    persistentAlive: true,
    healthy: true,
    devices: { version: 1, devices: [] },
  });
  assert.deepEqual(await probeSshNode({ runner, device: DEVICE }), {
    action: "bootstrap",
    reason: "persistent-unauthorized",
  });
});

test("probe skips private and foreign-owned nodes instead of connecting to them", async () => {
  for (const candidate of [
    presence("private", { ownerDeviceId: DEVICE.deviceId }),
    presence("persistent", { ownerDeviceId: null }),
  ]) {
    const isPrivate = candidate.kind === "private";
    const runner = new FakeRunner({
      persistent: candidate,
      persistentAlive: true,
      healthy: true,
      own: presence("ephemeral", { ownerDeviceId: "another-desktop" }),
      ownAlive: true,
    });
    const decision = await probeSshNode({ runner, device: DEVICE });
    assert.equal(decision.action, "bootstrap");
    if (isPrivate) {
      assert.equal(
        runner.commands.some((command) =>
          command.includes("authorized_devices"),
        ),
        false,
        "private nodes are skipped before authorization checks",
      );
    }
  }
});

test("probe treats missing, dead, unhealthy, and malformed presence as stale", async () => {
  const cases: FakeState[] = [
    {},
    {
      persistent: presence("persistent"),
      persistentAlive: false,
      healthy: true,
    },
    {
      persistent: presence("persistent"),
      persistentAlive: true,
      healthy: false,
    },
    { persistent: { not: "a presence" } },
    { own: presence("ephemeral"), ownAlive: false },
  ];
  for (const state of cases) {
    const runner = new FakeRunner(state);
    const decision = await probeSshNode({ runner, device: DEVICE });
    assert.equal(decision.action, "bootstrap");
  }
});

test("probe recovers a surviving own ephemeral node when persistent health fails", async () => {
  const runner = new FakeRunner({
    persistent: presence("persistent"),
    persistentAlive: true,
    healthy: false,
    own: presence("ephemeral"),
    ownAlive: true,
  });
  assert.equal(
    (await probeSshNode({ runner, device: DEVICE })).action,
    "recover",
  );
});

test("bootstrap reuses a cached runtime, authorizes only its own state root, and starts one lifeline forward", async () => {
  const runner = new FakeRunner({ cached: true, remotePort: 45_678 });
  const connection = await connectSshNode({
    runner,
    device: DEVICE,
    allocateLocalPort: async () => 34_567,
    fetchImpl: async () => ({ ok: true }) as Response,
    sleep: async () => {},
    now: () => 1_700_000_000_000,
  });
  assert.equal(connection.action, "bootstrap");
  assert.equal(connection.endpoint, "http://127.0.0.1:34567");
  assert.equal(connection.nodeId, "fresh-ephemeral");
  assert.deepEqual(runner.forwards, [
    {
      localPort: 34_567,
      remotePort: 45_678,
      remoteCommand: runner.forwards[0]?.remoteCommand,
    },
  ]);
  const start = runner.forwards[0]?.remoteCommand ?? "";
  assert.match(start, /bin\/metis" server --host 127\.0\.0\.1 --port 45678/u);
  assert.match(start, /--node-kind ephemeral/u);
  assert.match(start, /--owner-device-id 'desktop-test'/u);
  assert.match(start, /METIS_HOME="\$HOME\/\.metis\/nodes\/ssh-desktop-test"/u);
  const authorize = runner.commands.find((command) =>
    command.includes("printf"),
  );
  assert.ok(authorize);
  assert.ok(authorize.includes("ssh-desktop-test/authorized_devices.json"));
  assert.ok(authorize.includes("BEGIN PUBLIC KEY"));
  assert.equal(
    runner.commands.some((command) => command.includes("SHA256SUMS")),
    false,
    "an executable versioned runtime cache skips all release downloads",
  );
  connection.close();
  assert.equal(runner.closed, true);
});

test("uncached bootstrap verifies the archive checksum before tar unpack", async () => {
  const runner = new FakeRunner({ cached: false });
  await connectSshNode({
    runner,
    device: DEVICE,
    releaseBaseUrl: "file:///fixtures/releases",
    allocateLocalPort: async () => 34_568,
    fetchImpl: async () => ({ ok: true }) as Response,
    sleep: async () => {},
  });
  const install = runner.commands.find(
    (command) =>
      command.includes("archive.tar.gz") && command.includes("sha256sum"),
  );
  assert.ok(install);
  assert.ok(
    install.includes(
      "file:///fixtures/releases/v0.1.0/metis-host-linux-x64.tar.gz",
    ),
  );
  assert.ok(install.includes(CHECKSUM));
  assert.ok(
    install.indexOf("sha256sum") < install.indexOf("tar -xzf"),
    "checksum verification is ordered before unpacking",
  );
  assert.equal(
    install.includes(";;"),
    false,
    "generated POSIX shell has no empty commands",
  );
});

test("bootstrap supports Linux x64 and macOS arm64 remote targets", async () => {
  for (const remoteUname of ["Linux\nx86_64\n", "Darwin\narm64\n"]) {
    const runner = new FakeRunner({ cached: true, remoteUname });
    const connection = await connectSshNode({
      runner,
      device: DEVICE,
      allocateLocalPort: async () => 34_568,
      fetchImpl: async () => ({ ok: true }) as Response,
      sleep: async () => {},
    });
    assert.equal(connection.action, "bootstrap");
    assert.equal(runner.forwards.length, 1);
    connection.close();
  }
});

test("bootstrap rejects remote targets without published host artifacts before installation", async () => {
  for (const remoteUname of ["Linux\naarch64\n", "Darwin\nx86_64\n"]) {
    const runner = new FakeRunner({ cached: true, remoteUname });
    await assert.rejects(
      () => connectSshNode({ runner, device: DEVICE }),
      /Unsupported SSH remote target .* published host artifacts only for Linux x64 and macOS arm64/u,
    );
    assert.equal(
      runner.commands.some(
        (command) =>
          command.startsWith("test -x ") || command.includes("SHA256SUMS"),
      ),
      false,
      "unsupported targets must fail before cache checks or release downloads",
    );
    assert.equal(runner.forwards.length, 0);
  }
});

test("reuse and recovery open only forwarding sessions without runtime installation", async () => {
  for (const state of [
    {
      persistent: presence("persistent"),
      persistentAlive: true,
      healthy: true,
      devices: authorizedDevices(),
    },
    { own: presence("ephemeral"), ownAlive: true },
  ]) {
    const runner = new FakeRunner(state);
    const connection = await connectSshNode({
      runner,
      device: DEVICE,
      allocateLocalPort: async () => 34_569,
      fetchImpl: async () => ({ ok: true }) as Response,
      sleep: async () => {},
    });
    assert.notEqual(connection.action, "bootstrap");
    assert.equal(runner.forwards[0]?.remoteCommand, undefined);
    assert.equal(
      runner.commands.some((command) => command === "uname -s && uname -m"),
      false,
    );
  }
});

test("release URLs follow stable/nightly tags and SHA256SUMS parsing is asset-specific", () => {
  assert.equal(releaseTagForVersion("1.2.3"), "v1.2.3");
  assert.equal(
    releaseTagForVersion("1.2.3-nightly.20261215"),
    "v1.2.3-nightly.20261215",
  );
  assert.equal(
    resolveReleaseLocation({
      version: "1.2.3-nightly.20261215",
      platform: "linux",
      arch: "x64",
    }).archiveUrl,
    "https://github.com/duskgrow/metis/releases/download/v1.2.3-nightly.20261215/metis-host-linux-x64.tar.gz",
  );
  assert.deepEqual(
    resolveReleaseLocation({
      version: "1.2.3",
      platform: "darwin",
      arch: "arm64",
    }),
    {
      tag: "v1.2.3",
      archiveName: "metis-host-darwin-arm64.tar.gz",
      archiveUrl:
        "https://github.com/duskgrow/metis/releases/download/v1.2.3/metis-host-darwin-arm64.tar.gz",
      checksumsUrl:
        "https://github.com/duskgrow/metis/releases/download/v1.2.3/SHA256SUMS",
    },
  );
  const sums = `${"b".repeat(64)}  metis-host-linux-x64.tar.gz\n${CHECKSUM} *metis-host-darwin-arm64.tar.gz\n`;
  assert.equal(
    checksumForAsset(sums, "metis-host-darwin-arm64.tar.gz"),
    CHECKSUM,
  );
  assert.equal(checksumForAsset(sums, "metis-host-missing.tar.gz"), undefined);
});

test("SSH bookmark ids are stable per destination and reject unsafe device paths", async () => {
  assert.equal(
    sshDirectNodeId({ host: "builder", user: "me", port: 22 }),
    sshDirectNodeId({ host: "builder", user: "me", port: 22 }),
  );
  assert.notEqual(
    sshDirectNodeId({ host: "builder" }),
    sshDirectNodeId({ host: "other" }),
  );
  await assert.rejects(
    () =>
      probeSshNode({
        runner: new FakeRunner(),
        device: { ...DEVICE, deviceId: "../other" },
      }),
    /deviceId/u,
  );
});

test("recoverSshConnectionFromBookmark reconstructs legacy SSH bookmark defaults and custom ports", () => {
  assert.deepEqual(
    recoverSshConnectionFromBookmark({
      id: sshDirectNodeId({ host: "box.lan", user: "me" }),
      name: "SSH me@box.lan",
    }),
    { host: "box.lan", user: "me" },
  );
  assert.deepEqual(
    recoverSshConnectionFromBookmark({
      id: sshDirectNodeId({ host: "box.lan", user: "me", port: 2222 }),
      name: "SSH me@box.lan",
    }),
    { host: "box.lan", user: "me", port: 2222 },
  );
  assert.equal(
    recoverSshConnectionFromBookmark({
      id: "ssh-0000000000000000",
      name: "SSH me@box.lan",
    }),
    undefined,
  );
  assert.equal(
    recoverSshConnectionFromBookmark({ id: "direct-1", name: "SSH box" }),
    undefined,
  );
});

test("SSH args enable ServerAlive keepalives and POSIX ControlMaster/ControlPath (< 104 bytes) while keeping forwards isolated", () => {
  const conn = { host: "gpu.example.com", user: "alice", port: 2222 };
  const baseArgs = buildBaseSshArgs(conn);
  assert.ok(baseArgs.includes("ServerAliveInterval=15"));
  assert.ok(baseArgs.includes("ServerAliveCountMax=3"));
  assert.ok(baseArgs.includes("TCPKeepAlive=yes"));
  assert.ok(baseArgs.includes("BatchMode=yes"));

  // POSIX execute uses ControlMaster=auto + ControlPersist=60 + short deterministic ControlPath
  const controlPath = sshControlPath(conn, { platform: "linux", tmpDir: "/tmp" });
  assert.ok(controlPath);
  assert.equal(controlPath, sshControlPath(conn, { platform: "linux", tmpDir: "/tmp" }));
  assert.ok(Buffer.byteLength(controlPath, "utf8") < 104);
  assert.match(controlPath, /metis-ssh-[0-9a-f]{16}\.sock$/u);

  // Extremely long tmpDir (and macOS 60-byte TMPDIR) falls back to /tmp to stay <= 80 bytes
  // so OpenSSH's 17-byte temp suffix still fits inside macOS's 104-byte sockaddr_un.sun_path.
  const longTmp = "/var/folders/" + "a".repeat(95) + "/T";
  const safePath = sshControlPath(conn, { platform: "darwin", tmpDir: longTmp });
  assert.ok(safePath);
  assert.ok(Buffer.byteLength(safePath, "utf8") <= 80);
  assert.ok(safePath.startsWith("/tmp/metis-ssh-"));

  const mediumTmp = "/var/folders/" + "b".repeat(42) + "/T";
  const mediumSafePath = sshControlPath(conn, { platform: "darwin", tmpDir: mediumTmp });
  assert.ok(mediumSafePath);
  assert.ok(Buffer.byteLength(mediumSafePath, "utf8") <= 80);
  assert.ok(mediumSafePath.startsWith("/tmp/metis-ssh-"));

  // Different OS UIDs get distinct socket paths under shared /tmp.
  const uidA = sshControlPath(conn, { platform: "linux", tmpDir: "/tmp", uid: 1000 });
  const uidB = sshControlPath(conn, { platform: "linux", tmpDir: "/tmp", uid: 1001 });
  assert.notEqual(uidA, uidB);

  const execArgs = buildSshExecuteArgs(conn, "uname -s", { platform: "linux", tmpDir: "/tmp" });
  assert.ok(execArgs.includes("ControlMaster=auto"));
  assert.ok(execArgs.includes("ControlPersist=60"));
  assert.ok(execArgs.includes(`ControlPath=${controlPath}`));
  assert.ok(execArgs.includes("ServerAliveInterval=15"));

  // Forward tunnel keeps keepalives and isolates itself from the probe ControlMaster
  const forwardArgs = buildSshForwardArgs(
    conn,
    { localPort: 41000, remotePort: 4790 },
    { platform: "linux" },
  );
  assert.ok(forwardArgs.includes("ServerAliveInterval=15"));
  assert.ok(forwardArgs.includes("ServerAliveCountMax=3"));
  assert.ok(forwardArgs.includes("ExitOnForwardFailure=yes"));
  assert.ok(forwardArgs.includes("ControlMaster=no"));
  assert.ok(forwardArgs.includes("ControlPath=none"));

  // Windows omits POSIX ControlMaster/ControlPath cleanly while keeping keepalives
  assert.equal(sshControlPath(conn, { platform: "win32" }), undefined);
  const winExecArgs = buildSshExecuteArgs(conn, "uname -s", { platform: "win32" });
  assert.equal(winExecArgs.some((a) => a.startsWith("Control")), false);
  assert.ok(winExecArgs.includes("ServerAliveInterval=15"));
  const winForwardArgs = buildSshForwardArgs(
    conn,
    { localPort: 41000, remotePort: 4790 },
    { platform: "win32" },
  );
  assert.equal(winForwardArgs.some((a) => a.startsWith("Control")), false);
});
