import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  applyIsolatedRuntimeEnv,
  buildIsolatedRuntimeEnv,
  extractProcessLaunchToken,
  initializeMetisDefaultWorkspace,
  isMetisInternalControlPath,
  isMetisWorkSidecarPath,
  isTransientRemoteStreamError,
  METIS_PROFILE_BUNDLES,
  resolveMetisAcpCwdDir,
  resolveMetisAcpOverlayDir,
  resolveMetisAgentsHome,
  resolveMetisAgyPoliciesDir,
  resolveMetisArtifactsDir,
  resolveMetisDefaultModelConfigPath,
  resolveMetisDefaultWorkspaceDir,
  resolveMetisEnvSettingsPath,
  resolveMetisFastModelConfigPath,
  resolveMetisHome,
  resolveMetisHostConfigDir,
  resolveMetisHostHome,
  resolveMetisRolesDir,
  resolveMetisTempDir,
  resolveMetisTerminalTmpDir,
  resolveMetisWorkScratchDir,
  resolveMetisWorkSidecarDir,
  resolveMetisWorktreesDir,
} from "../dist/index.js";

test("extractProcessLaunchToken reads token from authenticatedUrl", () => {
  const token = extractProcessLaunchToken({
    authenticatedUrl: (base) => `${base}?token=test-launch-token-123`,
    authorizeIndex: () => true,
    authorizeConnect: () => {},
  });
  assert.equal(token, "test-launch-token-123");
});

test("isTransientRemoteStreamError classifies recoverable DSH Remote stream socket loss", () => {
  assert.equal(
    isTransientRemoteStreamError(
      Object.assign(new Error("api gateway: Remote stream WebSocket failed"), {
        name: "RemoteStreamCarrierError",
      }),
    ),
    true,
  );
  assert.equal(
    isTransientRemoteStreamError(
      new Error("api gateway: Remote stream WebSocket closed before opening"),
    ),
    true,
  );
  assert.equal(
    isTransientRemoteStreamError(
      new Error("api gateway: Remote stream reconnect requested"),
    ),
    true,
  );
  assert.equal(
    isTransientRemoteStreamError({
      name: "RemoteStreamCarrierError",
      message: "api gateway: Remote stream WebSocket closed",
    }),
    true,
  );
  assert.equal(
    isTransientRemoteStreamError(
      new Error("api gateway: invalid Remote stream frame"),
    ),
    false,
  );
  assert.equal(isTransientRemoteStreamError(new Error("session/agent-busy")), false);
  assert.equal(isTransientRemoteStreamError(undefined), false);
});

test("server profile stacks @metis bundles over @deepseek-ai/dsh-base", () => {
  assert.equal(METIS_PROFILE_BUNDLES.server[0], "@deepseek-ai/dsh-base");
  assert.ok(METIS_PROFILE_BUNDLES.server.includes("@metis/agent-base"));
  assert.ok(METIS_PROFILE_BUNDLES.server.includes("@metis/agent-server"));
});

test("buildIsolatedRuntimeEnv isolates DSH_HOME and strips leaked host DSH env vars", (t) => {
  const testDir = mkdtempSync(join(tmpdir(), "metis-runtime-env-test-"));
  t.after(() => rmSync(testDir, { recursive: true, force: true }));
  const metisHome = join(testDir, "home");
  const dirtyParentEnv: NodeJS.ProcessEnv = {
    PATH: "/usr/bin",
    DEEPSEEK_API_KEY: "keep-user-provider-key",
    DSH_HOME: "/home/user/.dsh",
    DSH_AGENTS_HOME: "/home/user/.agents",
    DSH_SESSION_ID: "parent-session-leak",
    DSH_WEB_URL: "http://127.0.0.1:9999",
    DSH_PROFILE: "web",
    DSH_NODE_EXECUTABLE: "/app/dsh/DeepSeek Harness",
    DSH_INSTALL_DIR: "/app/dsh/resources/app.asar/dsh",
    TMPDIR: "/tmp/operator-tmp",
    TEMP: "/tmp/operator-temp",
    TMP: "/tmp/operator-tmp",
  };

  const clean = buildIsolatedRuntimeEnv({
    metisHome,
    baseEnv: dirtyParentEnv,
    dshInstallDir: "/opt/metis/runtime",
  });

  assert.equal(clean.METIS_HOME, metisHome);
  assert.equal(clean.DSH_HOME, resolveMetisHostHome(metisHome));
  assert.equal(clean.DSH_HOME, join(metisHome, "host"));
  assert.equal(clean.DSH_AGENTS_HOME, resolveMetisAgentsHome(metisHome));
  assert.equal(clean.DSH_AGENTS_HOME, join(metisHome, "agents"));
  assert.equal(clean.DSH_INSTALL_DIR, "/opt/metis/runtime");
  const expectedTempDir = resolveMetisTempDir(metisHome);
  assert.equal(clean.TMPDIR, expectedTempDir);
  assert.equal(clean.TEMP, expectedTempDir);
  assert.equal(clean.TMP, expectedTempDir);
  if (process.platform !== "win32") {
    assert.equal(statSync(expectedTempDir).mode & 0o777, 0o700);
  }
  assert.equal(dirtyParentEnv.TMPDIR, "/tmp/operator-tmp");
  assert.equal(clean.DEEPSEEK_API_KEY, "keep-user-provider-key");
  assert.equal(clean.DSH_SESSION_ID, undefined);
  assert.equal(clean.DSH_WEB_URL, undefined);
  assert.equal(clean.DSH_PROFILE, undefined);
  assert.equal(clean.DSH_NODE_EXECUTABLE, undefined);

  const withoutExplicitInstall = buildIsolatedRuntimeEnv({
    metisHome,
    baseEnv: dirtyParentEnv,
  });
  assert.equal(withoutExplicitInstall.DSH_INSTALL_DIR, undefined);
});

test("applyIsolatedRuntimeEnv mutates target env in-place and removes leaked vars", (t) => {
  const testDir = mkdtempSync(join(tmpdir(), "metis-runtime-env-inplace-"));
  t.after(() => rmSync(testDir, { recursive: true, force: true }));
  const metisHome = join(testDir, "home");
  const env: NodeJS.ProcessEnv = {
    DSH_HOME: "/should/not/survive",
    DSH_SESSION_ID: "leaked",
    TMPDIR: "/should/not/survive",
  };

  const paths = applyIsolatedRuntimeEnv({ metisHome }, env);
  assert.equal(paths.metisHome, metisHome);
  assert.equal(paths.hostHome, join(metisHome, "host"));
  assert.equal(env.DSH_HOME, join(metisHome, "host"));
  assert.equal(env.DSH_AGENTS_HOME, join(metisHome, "agents"));
  assert.equal(env.TMPDIR, join(metisHome, "tmp"));
  assert.equal(env.TEMP, join(metisHome, "tmp"));
  assert.equal(env.TMP, join(metisHome, "tmp"));
  assert.equal(env.DSH_SESSION_ID, undefined);
});

test("resolveMetisDefaultWorkspaceDir resolves <METIS_HOME>/workspace", () => {
  const metisHome = resolve("/tmp/metis-workspace-test");
  assert.equal(
    resolveMetisDefaultWorkspaceDir(metisHome),
    join(metisHome, "workspace"),
  );
  assert.equal(
    resolveMetisDefaultWorkspaceDir(join(metisHome, ".", "nested", "..")),
    join(metisHome, "workspace"),
  );
});

test("resolveMetisAcpCwdDir resolves <METIS_HOME>/acp-cwd with explicit or env home", (t) => {
  const metisHome = resolve("/tmp/metis-acp-cwd-test");
  assert.equal(resolveMetisAcpCwdDir(metisHome), join(metisHome, "acp-cwd"));
  assert.equal(
    resolveMetisAcpCwdDir(`  ${join(metisHome, ".", "nested", "..")}  `),
    join(metisHome, "acp-cwd"),
  );

  const previous = process.env.METIS_HOME;
  const envHome = resolve("/tmp/metis-acp-cwd-env-home");
  process.env.METIS_HOME = envHome;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.METIS_HOME;
    } else {
      process.env.METIS_HOME = previous;
    }
  });
  assert.equal(resolveMetisAcpCwdDir(), join(resolveMetisHome(), "acp-cwd"));
  assert.equal(resolveMetisAcpCwdDir("   "), join(envHome, "acp-cwd"));
});

test("resolveMetisRolesDir, resolveMetisAcpOverlayDir, resolveMetisAgyPoliciesDir, and resolveMetisHostConfigDir resolve under METIS_HOME", (t) => {
  const metisHome = resolve("/tmp/metis-wave2a-dirs-test");
  const unnormalized = `  ${join(metisHome, ".", "nested", "..")}  `;

  assert.equal(resolveMetisRolesDir(metisHome), join(metisHome, "roles"));
  assert.equal(resolveMetisRolesDir(unnormalized), join(metisHome, "roles"));

  assert.equal(
    resolveMetisAcpOverlayDir(metisHome),
    join(metisHome, "acp-overlay"),
  );
  assert.equal(
    resolveMetisAcpOverlayDir(unnormalized),
    join(metisHome, "acp-overlay"),
  );

  assert.equal(
    resolveMetisAgyPoliciesDir(metisHome),
    join(metisHome, "runtime", "agy-policies"),
  );
  assert.equal(
    resolveMetisAgyPoliciesDir(unnormalized),
    join(metisHome, "runtime", "agy-policies"),
  );

  assert.equal(resolveMetisHostConfigDir(metisHome), join(metisHome, "host"));
  assert.equal(
    resolveMetisHostConfigDir(unnormalized),
    join(metisHome, "host"),
  );

  const previous = process.env.METIS_HOME;
  const envHome = resolve("/tmp/metis-wave2a-dirs-env-home");
  process.env.METIS_HOME = envHome;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.METIS_HOME;
    } else {
      process.env.METIS_HOME = previous;
    }
  });

  assert.equal(resolveMetisRolesDir(), join(envHome, "roles"));
  assert.equal(resolveMetisRolesDir("   "), join(envHome, "roles"));
  assert.equal(resolveMetisAcpOverlayDir(), join(envHome, "acp-overlay"));
  assert.equal(resolveMetisAcpOverlayDir("   "), join(envHome, "acp-overlay"));
  assert.equal(
    resolveMetisAgyPoliciesDir(),
    join(envHome, "runtime", "agy-policies"),
  );
  assert.equal(
    resolveMetisAgyPoliciesDir("   "),
    join(envHome, "runtime", "agy-policies"),
  );
  assert.equal(resolveMetisHostConfigDir(), join(envHome, "host"));
  assert.equal(resolveMetisHostConfigDir("   "), join(envHome, "host"));
});

test("resolveMetisEnvSettingsPath and resolveMetisTerminalTmpDir resolve lazily without creating directories", (t) => {
  const scratchRoot = mkdtempSync(join(tmpdir(), "metis-wave2b-paths-test-"));
  t.after(() => rmSync(scratchRoot, { recursive: true, force: true }));
  const metisHome = join(scratchRoot, "nonexistent-home");
  const unnormalized = `  ${join(metisHome, ".", "nested", "..")}  `;

  const envSettingsPath = resolveMetisEnvSettingsPath(metisHome);
  const terminalTmpDir = resolveMetisTerminalTmpDir(metisHome);

  assert.equal(envSettingsPath, join(metisHome, "host", "env-settings.json"));
  assert.equal(
    resolveMetisEnvSettingsPath(unnormalized),
    join(metisHome, "host", "env-settings.json"),
  );
  assert.equal(terminalTmpDir, join(metisHome, "tmp", "terminal"));
  assert.equal(
    resolveMetisTerminalTmpDir(unnormalized),
    join(metisHome, "tmp", "terminal"),
  );

  // Lazy guarantee: resolving paths must not touch the filesystem.
  assert.equal(existsSync(metisHome), false);
  assert.equal(existsSync(join(metisHome, "host")), false);
  assert.equal(existsSync(terminalTmpDir), false);

  const previous = process.env.METIS_HOME;
  const envHome = join(scratchRoot, "env-home");
  process.env.METIS_HOME = envHome;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.METIS_HOME;
    } else {
      process.env.METIS_HOME = previous;
    }
  });

  assert.equal(
    resolveMetisEnvSettingsPath(),
    join(envHome, "host", "env-settings.json"),
  );
  assert.equal(
    resolveMetisEnvSettingsPath("   "),
    join(envHome, "host", "env-settings.json"),
  );
  assert.equal(resolveMetisTerminalTmpDir(), join(envHome, "tmp", "terminal"));
  assert.equal(
    resolveMetisTerminalTmpDir("   "),
    join(envHome, "tmp", "terminal"),
  );
  assert.equal(existsSync(envHome), false);
});

test("resolveMetisArtifactsDir resolves <METIS_HOME>/artifacts lazily without creating directories", (t) => {
  const scratchRoot = mkdtempSync(join(tmpdir(), "metis-wave2c-artifacts-test-"));
  t.after(() => rmSync(scratchRoot, { recursive: true, force: true }));
  const metisHome = join(scratchRoot, "nonexistent-home");
  const unnormalized = `  ${join(metisHome, ".", "nested", "..")}  `;

  const artifactsDir = resolveMetisArtifactsDir(metisHome);
  assert.equal(artifactsDir, join(metisHome, "artifacts"));
  assert.equal(
    resolveMetisArtifactsDir(unnormalized),
    join(metisHome, "artifacts"),
  );

  // Lazy guarantee: resolving path must not touch the filesystem.
  assert.equal(existsSync(metisHome), false);
  assert.equal(existsSync(artifactsDir), false);

  const previous = process.env.METIS_HOME;
  const envHome = join(scratchRoot, "env-home");
  process.env.METIS_HOME = envHome;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.METIS_HOME;
    } else {
      process.env.METIS_HOME = previous;
    }
  });

  assert.equal(resolveMetisArtifactsDir(), join(envHome, "artifacts"));
  assert.equal(resolveMetisArtifactsDir("   "), join(envHome, "artifacts"));
  assert.equal(existsSync(envHome), false);
  assert.equal(existsSync(join(envHome, "artifacts")), false);
});

test("initializeMetisDefaultWorkspace initializes <METIS_HOME>/workspace when registry is empty", async () => {
  const metisHome = resolve("/tmp/metis-fresh-home");
  const expectedDir = resolveMetisDefaultWorkspaceDir(metisHome);
  let capturedPath: string | undefined;

  const fakeCtx = {
    get(serviceName: string) {
      if (serviceName !== "workspaceRegistry") return undefined;
      return {
        list: () => [],
        initializeDefault: async (resolveDirectory: () => Promise<string>) => {
          capturedPath = await resolveDirectory();
          return { id: "ws-default-1", path: capturedPath, title: "workspace" };
        },
      };
    },
  };

  const result = await initializeMetisDefaultWorkspace(fakeCtx, metisHome);
  assert.equal(result.status, "initialized");
  assert.equal(result.defaultDir, expectedDir);
  assert.equal(capturedPath, expectedDir);
  assert.deepEqual(result.workspace, {
    id: "ws-default-1",
    path: expectedDir,
    title: "workspace",
  });
});

test("initializeMetisDefaultWorkspace skips when registry already has workspaces", async () => {
  const metisHome = resolve("/tmp/metis-existing-home");
  let initializeCalls = 0;

  const fakeCtx = {
    get(serviceName: string) {
      if (serviceName !== "workspaceRegistry") return undefined;
      return {
        list: () => [
          {
            id: "ws-legacy",
            path: "/Users/alice/Documents/deepseek-harness/default-workspace",
            title: "default-workspace",
          },
        ],
        initializeDefault: async () => {
          initializeCalls += 1;
          return undefined;
        },
      };
    },
  };

  const result = await initializeMetisDefaultWorkspace(fakeCtx, metisHome);
  assert.equal(result.status, "skipped");
  assert.equal(result.defaultDir, resolveMetisDefaultWorkspaceDir(metisHome));
  assert.equal(result.workspace, undefined);
  assert.equal(initializeCalls, 0);
});

test("initializeMetisDefaultWorkspace skips when runtime rejects eligibility (historical sessions or deleted default)", async () => {
  const metisHome = resolve("/tmp/metis-history-home");
  let resolverCalled = false;

  const fakeCtx = {
    get(serviceName: string) {
      if (serviceName !== "workspaceRegistry") return undefined;
      return {
        list: () => [],
        initializeDefault: async (resolveDirectory: () => Promise<string>) => {
          void resolveDirectory;
          return undefined;
        },
      };
    },
  };

  const result = await initializeMetisDefaultWorkspace(fakeCtx, metisHome);
  assert.equal(result.status, "skipped");
  assert.equal(result.workspace, undefined);
  assert.equal(resolverCalled, false);
});

test("initializeMetisDefaultWorkspace treats returned existing default without invoking resolver as skipped", async () => {
  const metisHome = resolve("/tmp/metis-existing-default-home");
  const existing = {
    id: "ws-old-default",
    path: "/Users/alice/Documents/deepseek-harness/default-workspace",
    title: "default-workspace",
  };

  const fakeCtx = {
    workspaceRegistry: {
      initializeDefault: async () => existing,
    },
  };

  const result = await initializeMetisDefaultWorkspace(fakeCtx, metisHome);
  assert.equal(result.status, "skipped");
  assert.deepEqual(result.workspace, existing);
});

test("initializeMetisDefaultWorkspace returns unavailable when workspaceRegistry is absent", async () => {
  const metisHome = resolve("/tmp/metis-no-registry");
  const result = await initializeMetisDefaultWorkspace(
    { get: () => undefined },
    metisHome,
  );
  assert.equal(result.status, "unavailable");
  assert.equal(result.defaultDir, resolveMetisDefaultWorkspaceDir(metisHome));
  assert.equal(result.workspace, undefined);
});

test("resolveMetisFastModelConfigPath and resolveMetisWorkSidecarDir resolve lazily without creating directories", (t) => {
  const scratchRoot = mkdtempSync(join(tmpdir(), "metis-sidecar-fastmodel-test-"));
  t.after(() => rmSync(scratchRoot, { recursive: true, force: true }));
  const metisHome = join(scratchRoot, "nonexistent-home");
  const unnormalized = `  ${join(metisHome, ".", "nested", "..")}  `;

  const fastModelPath = resolveMetisFastModelConfigPath(metisHome);
  const sidecarDir = resolveMetisWorkSidecarDir(metisHome);

  assert.equal(fastModelPath, join(metisHome, "host", "fast-model.json"));
  assert.equal(
    resolveMetisFastModelConfigPath(unnormalized),
    join(metisHome, "host", "fast-model.json"),
  );
  assert.equal(sidecarDir, join(metisHome, "work", "sidecar"));
  assert.equal(
    resolveMetisWorkSidecarDir(unnormalized),
    join(metisHome, "work", "sidecar"),
  );

  // Lazy guarantee: resolving paths must not touch the filesystem.
  assert.equal(existsSync(metisHome), false);
  assert.equal(existsSync(join(metisHome, "host")), false);
  assert.equal(existsSync(sidecarDir), false);

  const previous = process.env.METIS_HOME;
  const envHome = join(scratchRoot, "env-home");
  process.env.METIS_HOME = envHome;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.METIS_HOME;
    } else {
      process.env.METIS_HOME = previous;
    }
  });

  assert.equal(
    resolveMetisFastModelConfigPath(),
    join(envHome, "host", "fast-model.json"),
  );
  assert.equal(
    resolveMetisFastModelConfigPath("   "),
    join(envHome, "host", "fast-model.json"),
  );
  assert.equal(resolveMetisWorkSidecarDir(), join(envHome, "work", "sidecar"));
  assert.equal(resolveMetisWorkSidecarDir("   "), join(envHome, "work", "sidecar"));
  assert.equal(existsSync(envHome), false);
});

test("resolveMetisDefaultModelConfigPath resolves <METIS_HOME>/host/default-model.json lazily without creating directories", (t) => {
  const scratchRoot = mkdtempSync(join(tmpdir(), "metis-default-model-path-test-"));
  t.after(() => rmSync(scratchRoot, { recursive: true, force: true }));
  const metisHome = join(scratchRoot, "nonexistent-home");
  const unnormalized = `  ${join(metisHome, ".", "nested", "..")}  `;

  const defaultModelPath = resolveMetisDefaultModelConfigPath(metisHome);
  assert.equal(defaultModelPath, join(metisHome, "host", "default-model.json"));
  assert.equal(
    resolveMetisDefaultModelConfigPath(unnormalized),
    join(metisHome, "host", "default-model.json"),
  );
  assert.equal(existsSync(metisHome), false);
  assert.equal(existsSync(join(metisHome, "host")), false);

  const previous = process.env.METIS_HOME;
  const envHome = join(scratchRoot, "env-home");
  process.env.METIS_HOME = envHome;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.METIS_HOME;
    } else {
      process.env.METIS_HOME = previous;
    }
  });

  assert.equal(
    resolveMetisDefaultModelConfigPath(),
    join(envHome, "host", "default-model.json"),
  );
  assert.equal(
    resolveMetisDefaultModelConfigPath("   "),
    join(envHome, "host", "default-model.json"),
  );
  assert.equal(existsSync(envHome), false);
});

test("isMetisWorkSidecarPath and isMetisInternalControlPath isolate internal roots while keeping scratch distinct and allowing worktrees", () => {
  const metisHome = resolve("/tmp/metis-internal-paths-test");
  const sidecarDir = resolveMetisWorkSidecarDir(metisHome);
  const scratchDir = resolveMetisWorkScratchDir(metisHome);
  const acpCwdDir = resolveMetisAcpCwdDir(metisHome);
  const acpOverlayDir = resolveMetisAcpOverlayDir(metisHome);
  const worktreeDir = join(resolveMetisWorktreesDir(metisHome), "metis", "feat-x");
  const userRepo = resolve("/tmp/user-projects/metis");

  // Sidecar checks (must keep work/scratch distinct!)
  assert.equal(isMetisWorkSidecarPath(sidecarDir, metisHome), true);
  assert.equal(isMetisWorkSidecarPath(join(sidecarDir, "nested"), metisHome), true);
  assert.equal(isMetisWorkSidecarPath("/home/remote/.metis/work/sidecar", metisHome), true);
  assert.equal(isMetisWorkSidecarPath("C:\\Users\\alice\\.metis\\work\\sidecar", metisHome), true);
  assert.equal(isMetisWorkSidecarPath(scratchDir, metisHome), false);
  assert.equal(isMetisWorkSidecarPath("/home/remote/.metis/work/scratch", metisHome), false);
  assert.equal(isMetisWorkSidecarPath(acpCwdDir, metisHome), false);
  assert.equal(isMetisWorkSidecarPath(worktreeDir, metisHome), false);
  assert.equal(isMetisWorkSidecarPath(userRepo, metisHome), false);
  assert.equal(isMetisWorkSidecarPath("", metisHome), false);

  // Internal control path checks ($METIS_HOME itself + all internal subdirectories except worktrees/**)
  assert.equal(isMetisInternalControlPath(metisHome, metisHome), true);
  assert.equal(isMetisInternalControlPath(join(metisHome, "work", "chief"), metisHome), true);
  assert.equal(isMetisInternalControlPath(join(metisHome, "acp-sessions"), metisHome), true);
  assert.equal(isMetisInternalControlPath(join(metisHome, "drafts"), metisHome), true);
  assert.equal(isMetisInternalControlPath(join(metisHome, "host"), metisHome), true);
  assert.equal(isMetisInternalControlPath(sidecarDir, metisHome), true);
  assert.equal(isMetisInternalControlPath(join(sidecarDir, "turn-1"), metisHome), true);
  assert.equal(isMetisInternalControlPath(scratchDir, metisHome), true);
  assert.equal(isMetisInternalControlPath(join(scratchDir, "run-1"), metisHome), true);
  assert.equal(isMetisInternalControlPath(acpCwdDir, metisHome), true);
  assert.equal(isMetisInternalControlPath(acpOverlayDir, metisHome), true);
  assert.equal(isMetisInternalControlPath("/home/remote/.metis", metisHome), true);
  assert.equal(isMetisInternalControlPath("/home/remote/.metis/work/chief", metisHome), true);
  assert.equal(isMetisInternalControlPath("/home/remote/.metis/work/sidecar", metisHome), true);
  assert.equal(isMetisInternalControlPath("/home/remote/.metis/work/scratch", metisHome), true);
  assert.equal(isMetisInternalControlPath("/home/remote/.metis/acp-sessions", metisHome), true);
  assert.equal(isMetisInternalControlPath("/home/remote/.metis/drafts", metisHome), true);
  assert.equal(isMetisInternalControlPath("/home/remote/.metis/host", metisHome), true);
  assert.equal(isMetisInternalControlPath("C:\\Users\\alice\\.metis\\work\\chief", metisHome), true);
  assert.equal(isMetisInternalControlPath("C:\\Users\\alice\\.metis\\work\\sidecar", metisHome), true);
  assert.equal(isMetisInternalControlPath("C:\\Users\\alice\\.metis\\acp-overlay\\role", metisHome), true);

  // Dot-segment traversal must NOT bypass worktrees allowlist into internal control roots
  assert.equal(
    isMetisWorkSidecarPath("/home/remote/.metis/worktrees/x/../../work/sidecar", metisHome),
    true,
  );
  assert.equal(
    isMetisInternalControlPath("/home/remote/.metis/worktrees/x/../../work/sidecar", metisHome),
    true,
  );
  assert.equal(
    isMetisWorkSidecarPath("C:\\Users\\alice\\.metis\\worktrees\\x\\..\\..\\work\\sidecar", metisHome),
    true,
  );
  assert.equal(
    isMetisInternalControlPath(
      "C:\\Users\\alice\\.metis\\worktrees\\x\\..\\..\\work\\scratch",
      metisHome,
    ),
    true,
  );

  // Explicit allowances: managed Git worktrees and user repos
  assert.equal(isMetisInternalControlPath(worktreeDir, metisHome), false);
  assert.equal(isMetisInternalControlPath("/home/remote/.metis/worktrees/metis/main", metisHome), false);
  assert.equal(isMetisInternalControlPath(userRepo, metisHome), false);
  assert.equal(isMetisInternalControlPath("", metisHome), false);
});
