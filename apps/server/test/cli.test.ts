import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { safeRemoveTree } from "../../../scripts/safe-rm.mjs";
import {
  DSH_WEB_UI_DISABLED_ROW_IDS,
  METIS_PROFILE_BUNDLES,
  loadDshProfileRuntime,
  resolveMetisDefaultWorkspaceDir,
} from "@metis/dsh-adapter";
import { generateDeviceKeyPair } from "@metis/protocol";
import { isHeadlessServerMode, runMetisCli } from "../dist/cli.js";
import {
  bootstrapServerDefaultWorkspace,
  buildApiOnlyPatchContent,
  ensureMetisServerProfile,
  finalizeServerReadiness,
  resolveServerProfileBundles,
  startBackgroundShellPathHydration,
  unlinkMetisProfileLinks,
} from "../dist/launcher.js";

test("metis CLI supports pair --pubkey, devices, and revoke under isolated METIS_HOME", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "metis-cli-test-"));
  try {
    const metisHome = join(tempDir, "metis-home");
    const pubFile = join(tempDir, "desktop.pub");
    const keys = generateDeviceKeyPair();
    writeFileSync(pubFile, keys.publicKeyPem, "utf8");

    const logs: string[] = [];
    const errors: string[] = [];
    const io = {
      log: (line: string) => logs.push(line),
      error: (line: string) => errors.push(line),
      env: { METIS_HOME: metisHome },
    };

    const pairCode = await runMetisCli(
      [
        "pair",
        "--device-id",
        "win-desktop",
        "--label",
        "Windows Desktop",
        "--pubkey",
        pubFile,
      ],
      io,
    );
    assert.equal(pairCode, 0);
    assert.equal(errors.length, 0);
    assert.match(logs.at(-1) ?? "", /"deviceId": "win-desktop"/);

    const listCode = await runMetisCli(["devices"], io);
    assert.equal(listCode, 0);
    const listed = JSON.parse(logs.at(-1) ?? "{}") as {
      devices: Array<{ deviceId: string; revokedAt?: number }>;
    };
    assert.equal(listed.devices.length, 1);
    assert.equal(listed.devices[0]?.deviceId, "win-desktop");
    assert.equal(listed.devices[0]?.revokedAt, undefined);

    const revokeCode = await runMetisCli(
      ["revoke", "--device-id", "win-desktop"],
      io,
    );
    assert.equal(revokeCode, 0);
    assert.match(logs.at(-1) ?? "", /"ok": true/);

    const dryRunCode = await runMetisCli(["server", "--dry-run"], io);
    assert.equal(dryRunCode, 0);
    assert.ok(logs.some((line) => line.includes("@metis/agent-server")));
  } finally {
    safeRemoveTree(tempDir);
  }
});

test("metis CLI pair --pubkey - reads a PEM public key from stdin", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "metis-cli-stdin-test-"));
  try {
    const metisHome = join(tempDir, "metis-home");
    const keys = generateDeviceKeyPair();
    const logs: string[] = [];
    const errors: string[] = [];
    const io = {
      log: (line: string) => logs.push(line),
      error: (line: string) => errors.push(line),
      env: { METIS_HOME: metisHome },
      readStdin: () => keys.publicKeyPem,
    };

    const code = await runMetisCli(
      [
        "pair",
        "--device-id",
        "stdin-desktop",
        "--label",
        "Stdin Desktop",
        "--pubkey",
        "-",
      ],
      io,
    );
    assert.equal(code, 0);
    assert.equal(errors.length, 0);
    assert.match(logs.at(-1) ?? "", /Existing client public key authorized/);

    const listCode = await runMetisCli(["devices"], io);
    assert.equal(listCode, 0);
    const listed = JSON.parse(logs.at(-1) ?? "{}") as {
      devices: Array<{ deviceId: string }>;
    };
    assert.equal(listed.devices[0]?.deviceId, "stdin-desktop");
  } finally {
    safeRemoveTree(tempDir);
  }
});

test("ensureMetisServerProfile refreshes stale and dangling symlinks without clobbering real dirs", () => {
  const tempDir = mkdtempSync(join(tmpdir(), "metis-profile-links-"));
  const profileDir = join(tempDir, "profile");
  const metisScopeDir = join(profileDir, "node_modules", "@metis");
  const staleTarget = join(tempDir, "old-install-agent-base");
  const missingTarget = join(tempDir, "deleted-install-agent-server");
  const realDir = join(metisScopeDir, "protocol");
  const linkType = process.platform === "win32" ? "junction" : "dir";

  try {
    mkdirSync(metisScopeDir, { recursive: true });
    mkdirSync(staleTarget, { recursive: true });
    mkdirSync(realDir, { recursive: true });
    writeFileSync(join(realDir, "keep.txt"), "user-owned", "utf8");

    symlinkSync(staleTarget, join(metisScopeDir, "agent-base"), linkType);
    symlinkSync(missingTarget, join(metisScopeDir, "agent-server"), linkType);

    ensureMetisServerProfile(profileDir);

    const expectedBase = realpathSync(
      resolve(import.meta.dirname, "../../../packages/agent-base"),
    );
    const expectedServer = realpathSync(
      resolve(import.meta.dirname, "../../../packages/agent-server"),
    );
    const expectedWorkCore = realpathSync(
      resolve(import.meta.dirname, "../../../packages/work-core"),
    );

    assert.equal(realpathSync(join(metisScopeDir, "agent-base")), expectedBase);
    assert.equal(
      realpathSync(join(metisScopeDir, "agent-server")),
      expectedServer,
    );
    assert.equal(
      realpathSync(join(metisScopeDir, "work-core")),
      expectedWorkCore,
    );
    assert.equal(lstatSync(realDir).isSymbolicLink(), false);
    assert.equal(lstatSync(realDir).isDirectory(), true);

    unlinkMetisProfileLinks(profileDir);
    assert.equal(existsSync(join(metisScopeDir, "work-core")), false);
    assert.equal(existsSync(join(metisScopeDir, "agent-server")), false);
    assert.equal(existsSync(join(realDir, "keep.txt")), true);
  } finally {
    unlinkMetisProfileLinks(profileDir);
    safeRemoveTree(tempDir);
  }
});

test("API-only headless mode keeps HTTP/WS bundles, disables browser UI rows via cordis.patch.yml, and loads in DSH", async () => {
  assert.deepEqual(
    resolveServerProfileBundles(false),
    METIS_PROFILE_BUNDLES.server,
  );
  assert.deepEqual(
    resolveServerProfileBundles(true),
    METIS_PROFILE_BUNDLES.headless,
  );
  assert.equal(
    resolveServerProfileBundles(true).includes("@deepseek-ai/dsh-web-app"),
    true,
  );
  assert.equal(
    resolveServerProfileBundles(true).includes("@metis/agent-server"),
    true,
  );
  assert.equal(
    resolveServerProfileBundles(true).includes("@metis/ui-web-plugins"),
    false,
  );

  assert.equal(isHeadlessServerMode(["server"], {}), true);
  assert.equal(isHeadlessServerMode(["server", "--headless"], {}), true);
  assert.equal(isHeadlessServerMode(["server", "--legacy-web-ui"], {}), false);
  assert.equal(
    isHeadlessServerMode(["server"], { METIS_LEGACY_WEB_UI: "1" }),
    false,
  );
  assert.equal(
    isHeadlessServerMode(["server"], { METIS_SERVER_HEADLESS: "0" }),
    false,
  );
  assert.equal(
    isHeadlessServerMode(["server", "--legacy-web-ui"], {
      METIS_SERVER_HEADLESS: "1",
    }),
    false,
  );

  const tempDir = mkdtempSync(join(tmpdir(), "metis-headless-profile-"));
  const profileDir = join(tempDir, "profile");
  try {
    ensureMetisServerProfile(profileDir, { headless: true });
    const manifest = JSON.parse(
      readFileSync(join(profileDir, "package.json"), "utf8"),
    ) as {
      dsh?: { profile?: { bundles?: string[] } };
    };
    assert.deepEqual(manifest.dsh?.profile?.bundles, [
      ...METIS_PROFILE_BUNDLES.headless,
    ]);

    const patchContent = readFileSync(
      join(profileDir, "cordis.patch.yml"),
      "utf8",
    );
    assert.equal(patchContent, buildApiOnlyPatchContent());
    for (const rowId of DSH_WEB_UI_DISABLED_ROW_IDS) {
      assert.match(
        patchContent,
        new RegExp(`- id: ${rowId}\\n  disabled: true`),
      );
    }

    // Verify DSH profile loader parses all bundles + the 4 API-only disable patches cleanly
    const runtime = await loadDshProfileRuntime();
    const loaded = runtime.loadProfileDirectory(
      "metis-server",
      profileDir,
      runtime.installAnchor,
    ) as {
      readonly skippedBundles: readonly unknown[];
      readonly patches: ReadonlyArray<{
        readonly id?: string;
        readonly disabled?: boolean;
      }>;
    };
    assert.deepEqual(loaded.skippedBundles, []);
    assert.deepEqual(
      loaded.patches.map((p) => ({ id: p.id, disabled: p.disabled })),
      DSH_WEB_UI_DISABLED_ROW_IDS.map((id) => ({ id, disabled: true })),
    );

    // Switching back to full mode restores default empty patch if unmodified
    ensureMetisServerProfile(profileDir, { headless: false });
    assert.match(
      readFileSync(join(profileDir, "cordis.patch.yml"), "utf8"),
      /\[\]\n$/u,
    );

    // User-customized cordis.patch.yml is preserved
    const customPatch = "- id: custom-row\n  disabled: true\n";
    writeFileSync(join(profileDir, "cordis.patch.yml"), customPatch, "utf8");
    ensureMetisServerProfile(profileDir, { headless: true });
    assert.equal(
      readFileSync(join(profileDir, "cordis.patch.yml"), "utf8"),
      customPatch,
    );

    const flagLogs: string[] = [];
    const flagCode = await runMetisCli(["server", "--dry-run"], {
      log: (line) => flagLogs.push(line),
      error: () => {},
      env: { METIS_HOME: join(tempDir, "home") },
    });
    assert.equal(flagCode, 0);
    assert.ok(flagLogs.some((line) => line.includes("headless")));
    assert.ok(
      flagLogs.some((line) => line.includes("@deepseek-ai/dsh-web-app")),
    );
    assert.ok(flagLogs.some((line) => line.includes("@metis/agent-server")));
    assert.equal(
      flagLogs.some((line) => line.includes("@metis/ui-web-plugins")),
      false,
    );
  } finally {
    unlinkMetisProfileLinks(profileDir);
    safeRemoveTree(tempDir);
  }
});

test("bootstrapServerDefaultWorkspace initializes empty registry to <METIS_HOME>/workspace and preserves non-empty state", async () => {
  const metisHome = resolve("/tmp/metis-server-bootstrap-test");
  const expectedDir = resolveMetisDefaultWorkspaceDir(metisHome);

  // 1. Clean empty registry -> initializes <METIS_HOME>/workspace and logs
  const logs: string[] = [];
  const warns: string[] = [];
  const cleanCtx = {
    get: (name: string) =>
      name === "workspaceRegistry"
        ? {
            list: () => [],
            initializeDefault: async (
              resolveDirectory: () => Promise<string>,
            ) => {
              const dir = await resolveDirectory();
              return { id: "ws-1", path: dir, title: "workspace" };
            },
          }
        : undefined,
  };
  const initialized = await bootstrapServerDefaultWorkspace(
    cleanCtx,
    metisHome,
    {
      log: (line) => logs.push(line),
      warn: (line) => warns.push(line),
    },
  );
  assert.equal(initialized?.status, "initialized");
  assert.equal(initialized?.workspace?.path, expectedDir);
  assert.equal(warns.length, 0);
  assert.ok(logs.some((line) => line.includes(expectedDir)));

  // 2. Existing workspace present -> skips silently without touching registry
  const existingLogs: string[] = [];
  let existingCalls = 0;
  const populatedCtx = {
    get: (name: string) =>
      name === "workspaceRegistry"
        ? {
            list: () => [
              { id: "ws-old", path: "/existing/user/repo", title: "repo" },
            ],
            initializeDefault: async () => {
              existingCalls += 1;
              return undefined;
            },
          }
        : undefined,
  };
  const skipped = await bootstrapServerDefaultWorkspace(
    populatedCtx,
    metisHome,
    {
      log: (line) => existingLogs.push(line),
      warn: (line) => warns.push(line),
    },
  );
  assert.equal(skipped?.status, "skipped");
  assert.equal(existingCalls, 0);
  assert.equal(existingLogs.length, 0);

  // 3. Unexpected registry error -> warns without crashing startup
  const errWarns: string[] = [];
  const failingCtx = {
    get: (name: string) =>
      name === "workspaceRegistry"
        ? {
            list: () => [],
            initializeDefault: async () => {
              throw new Error("disk full");
            },
          }
        : undefined,
  };
  const failed = await bootstrapServerDefaultWorkspace(failingCtx, metisHome, {
    log: () => {},
    warn: (line) => errWarns.push(line),
  });
  assert.equal(failed, undefined);
  assert.ok(errWarns.some((line) => line.includes("disk full")));
});

test("startBackgroundShellPathHydration does not block startup on slow shells and merges safely when resolved", async () => {
  let resolveSlow!: (value: string | undefined) => void;
  const slowEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin:/bin" };

  const slow = startBackgroundShellPathHydration({
    platform: "linux",
    env: slowEnv,
    resolveShellPath: () =>
      new Promise<string | undefined>((resolvePromise) => {
        resolveSlow = resolvePromise;
      }),
  });

  const startMs = Date.now();
  const completedInGrace = await slow.waitWithGrace(25);
  const elapsedMs = Date.now() - startMs;
  assert.equal(completedInGrace, false);
  assert.ok(elapsedMs < 300, `expected bounded grace wait, took ${elapsedMs}ms`);
  assert.equal(slowEnv.PATH, "/usr/bin:/bin");

  // Simulate another startup step appending to PATH before the slow shell finishes
  slowEnv.PATH = "/custom/runtime/bin:/usr/bin:/bin";
  resolveSlow("/home/user/.nvm/bin:/usr/bin");
  await slow.settled;
  assert.equal(
    slowEnv.PATH,
    "/home/user/.nvm/bin:/usr/bin:/custom/runtime/bin:/bin",
  );

  // Fast shell resolves within grace window
  const fastEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
  const fast = startBackgroundShellPathHydration({
    platform: "linux",
    env: fastEnv,
    resolveShellPath: async () => "/opt/homebrew/bin:/usr/bin",
  });
  assert.equal(await fast.waitWithGrace(200), true);
  assert.equal(fastEnv.PATH, "/opt/homebrew/bin:/usr/bin");
});

test("finalizeServerReadiness emits [metis-server] listening: strictly after presence and default workspace bootstrap", async () => {
  const order: string[] = [];
  const logs: string[] = [];
  const warns: string[] = [];

  const result = await finalizeServerReadiness({
    metisHome: resolve("/tmp/metis-readiness-order"),
    ctx: {
      webServer: { getOrigin: () => "http://127.0.0.1:4899" },
    },
    nodeId: "test-node",
    presence: {
      kind: "private",
      ownerDeviceId: "dev-1",
      hubUrl: null,
    },
    logger: {
      log: (line) => {
        logs.push(line);
        if (line.startsWith("[metis-server] listening:")) {
          order.push("listening");
        }
      },
      warn: (line) => warns.push(line),
    },
    ensurePresence: async () => {
      await Promise.resolve();
      order.push("presence");
      return true;
    },
    bootstrapWorkspace: async () => {
      await Promise.resolve();
      order.push("workspace");
      return undefined;
    },
    resolveOrigin: async () => "http://127.0.0.1:4899",
  });

  assert.equal(result.presenceWritten, true);
  assert.equal(result.originUrl, "http://127.0.0.1:4899");
  assert.deepEqual(order, ["presence", "workspace", "listening"]);
  assert.deepEqual(warns, []);
  assert.ok(logs.includes("[metis-server] listening: http://127.0.0.1:4899"));
});
