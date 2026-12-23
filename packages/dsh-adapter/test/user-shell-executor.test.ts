import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { Context } from "@deepseek-ai/cordis";
import type { Config as BashExecutorConfig } from "@deepseek-ai/dsh-bash-local";
import type { SandboxExecutionPolicy, SandboxPolicy } from "@deepseek-ai/dsh-sandbox";
import MetisUserShellExecutor, {
  type MetisProjectEnvResolverLike,
  type MetisUserShellExecutorInternals,
} from "../dist/user-shell-executor.js";
import { apply as applyUserShellTool } from "../dist/user-shell-tool.js";
import { resolveUserShell } from "../dist/index.js";

function makeVolatile<T>(value: T) {
  return { get: () => value } as unknown as BashExecutorConfig[keyof BashExecutorConfig];
}

function createExecutorConfig(cwd: string): BashExecutorConfig {
  return {
    cwd: makeVolatile<string | undefined>(cwd),
    timeoutMs: makeVolatile(30_000),
    maxTimeoutMs: makeVolatile(60_000),
    maxOutputBytes: makeVolatile(64_000),
    maxSpillBytes: makeVolatile(1_048_576),
    graceMs: makeVolatile(1_000),
  } as unknown as BashExecutorConfig;
}

interface RecordedResolveCall {
  readonly command: string;
  readonly env: Readonly<Record<string, string>> | undefined;
}

interface RecordedSpawnSpec {
  readonly argv: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

interface RecordedConfineCall {
  readonly argv: readonly string[];
  readonly policy: SandboxPolicy;
}

interface HarnessOptions {
  readonly defaultMode?: SandboxExecutionPolicy["mode"];
  readonly resolverMode?: "cordis-proxy" | "plain-object" | "absent-cordis-proxy";
  readonly metisEnvResolver?: MetisProjectEnvResolverLike;
  readonly internals?: MetisUserShellExecutorInternals;
  readonly cwd?: string;
}

function createExecutorHarness(options: HarnessOptions = {}) {
  const cwd = options.cwd ?? "/tmp/project-workdir";
  const defaultMode = options.defaultMode ?? "danger-full-access";
  const resolveCalls: RecordedResolveCall[] = [];
  const spawnCalls: RecordedSpawnSpec[] = [];
  const confineCalls: RecordedConfineCall[] = [];
  const warnings: string[] = [];
  const cleanups: Array<() => void> = [];

  const subprocess = {
    async resolveExecutable(
      command: string,
      env?: Readonly<Record<string, string>>,
    ): Promise<string> {
      resolveCalls.push({ command, env });
      if (command.startsWith("/") || command.includes(":\\")) {
        return command;
      }
      const firstPathDir = env?.PATH?.split(":")[0];
      return firstPathDir ? join(firstPathDir, command) : `/usr/bin/${command}`;
    },
    spawn(spec: RecordedSpawnSpec) {
      spawnCalls.push(spec);
      const reader = {
        readFrom: () => ({ text: "", lossy: false, nextOffset: 0 }),
      };
      return {
        collected: { stdout: reader, stderr: reader },
        done: Promise.resolve({ exitCode: 0, signal: null }),
        terminate: () => {},
      };
    },
  };

  const sandbox = {
    async confine(argv: readonly string[], policy: SandboxPolicy) {
      confineCalls.push({ argv, policy });
      return {
        argv: ["/usr/bin/bwrap", "--", ...argv],
        enforcement: "kernel",
        denialSignatures: [],
        runnerFailureRules: [],
      };
    },
  };

  const sandboxPolicy = {
    defaultMode,
    resolve: (): SandboxExecutionPolicy =>
      defaultMode === "workspace-write"
        ? { mode: "workspace-write", workspaceRoot: cwd }
        : { mode: defaultMode },
  };

  const logger = {
    warn: (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    },
  };

  const services = new Map<string, unknown>([
    ["subprocess", subprocess],
    ["sandbox", sandbox],
    ["sandboxPolicy", sandboxPolicy],
    ["logger", logger],
  ]);
  if (
    options.metisEnvResolver !== undefined &&
    options.resolverMode !== "absent-cordis-proxy"
  ) {
    services.set("metisEnvResolver", options.metisEnvResolver);
  }

  let ctx: unknown;
  if (options.resolverMode === "plain-object") {
    ctx = {
      reflect: { provide: () => {} },
      effect: (fn: () => () => void) => {
        cleanups.push(fn());
      },
      subprocess,
      sandbox,
      sandboxPolicy,
      logger,
      ...(options.metisEnvResolver
        ? { metisEnvResolver: options.metisEnvResolver }
        : {}),
    };
  } else {
    // Strict Cordis-like proxy: accessing uninjected optional services directly
    // throws, while ctx.get(key) safely resolves registered services.
    const allowedDirect = new Set([
      "reflect",
      "effect",
      "get",
      "subprocess",
      "sandbox",
      "sandboxPolicy",
    ]);
    const base: Record<string, unknown> = {
      reflect: { provide: () => {} },
      effect: (fn: () => () => void) => {
        cleanups.push(fn());
      },
      get: (key: string) => services.get(key),
      subprocess,
      sandbox,
      sandboxPolicy,
    };
    ctx = new Proxy(base, {
      get(target, prop, receiver) {
        if (typeof prop === "symbol") {
          return Reflect.get(target, prop, receiver);
        }
        if (!allowedDirect.has(prop)) {
          throw new Error(`cannot get property "${prop}" without inject`);
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  }

  const executor = new MetisUserShellExecutor(
    ctx as Context,
    createExecutorConfig(cwd),
    options.internals,
  );

  return {
    executor,
    resolveCalls,
    spawnCalls,
    confineCalls,
    warnings,
    dispose: () => {
      for (const cleanup of cleanups) cleanup();
    },
  };
}

test("MetisUserShellExecutor dynamically resolves direnv env/PATH via Cordis ctx.get('metisEnvResolver') without tripping proxy traps", async (t) => {
  const resolverCalls: Array<{ cwd: string; baseEnv?: NodeJS.ProcessEnv }> = [];
  const harness = createExecutorHarness({
    resolverMode: "cordis-proxy",
    internals: {
      platform: "linux",
      env: {
        PATH: "/usr/bin",
        HOME: "/home/tester",
        SHELL: "/bin/bash",
        DEEPSEEK_API_KEY: "host-secret-must-not-leak",
        DSH_SESSION_ID: "host-dsh-session-must-not-leak",
        PAGER: "less",
      },
    },
    metisEnvResolver: {
      async resolveProjectEnv(opts) {
        resolverCalls.push(opts);
        return {
          env: {
            ...opts.baseEnv,
            PATH: "/nix/store/project-env/bin:/usr/bin",
            DIRENV_LOADED: "1",
            PROJECT_TOKEN: "project-scoped-from-envrc",
            PAGER: "most",
            GIT_TERMINAL_PROMPT: "1",
            DSH_HOME: "/should-be-stripped",
          },
          shell: resolveUserShell({
            platform: "linux",
            shellOverride: "bash",
          }),
          warnings: ["direnv notice"],
        };
      },
    },
  });
  t.after(() => harness.dispose());

  const spec = harness.executor.resolve({
    command: "which node && echo $DIRENV_LOADED",
    workdir: "/work/repo-a",
    env: {
      CALLER_OVERRIDE: "yes",
      DIRENV_LOADED: "spec-wins",
    },
    dshEnv: {
      DSH_SESSION_ID: "active-session-id",
    },
  });

  const execution = await harness.executor.execute(spec);
  const result = await execution.result();
  assert.equal(result.exitCode, 0);

  // Resolver received cwd and scrubbed baseEnv (no host secrets or DSH_*).
  assert.equal(resolverCalls.length, 1);
  assert.equal(resolverCalls[0]?.cwd, "/work/repo-a");
  assert.equal(resolverCalls[0]?.baseEnv?.DEEPSEEK_API_KEY, undefined);
  assert.equal(resolverCalls[0]?.baseEnv?.DSH_SESSION_ID, undefined);
  assert.equal(resolverCalls[0]?.baseEnv?.HOME, "/home/tester");

  // resolveExecutable received the direnv-injected PATH and resolved `bash` from it!
  assert.equal(harness.resolveCalls.length, 1);
  assert.equal(harness.resolveCalls[0]?.command, "bash");
  assert.equal(
    harness.resolveCalls[0]?.env?.PATH,
    "/nix/store/project-env/bin:/usr/bin",
  );

  // Spawn received merged env with exact precedence:
  // resolvedEnv < model-safe overrides < spec.env < spec.dshEnv
  assert.equal(harness.spawnCalls.length, 1);
  const spawned = harness.spawnCalls[0]!;
  assert.deepEqual(spawned.argv, [
    "/nix/store/project-env/bin/bash",
    "-ic",
    "which node && echo $DIRENV_LOADED",
  ]);
  assert.equal(spawned.env?.PATH, "/nix/store/project-env/bin:/usr/bin");
  assert.equal(spawned.env?.PROJECT_TOKEN, "project-scoped-from-envrc");
  assert.equal(spawned.env?.DIRENV_LOADED, "spec-wins");
  assert.equal(spawned.env?.CALLER_OVERRIDE, "yes");
  assert.equal(spawned.env?.PAGER, "cat");
  assert.equal(spawned.env?.GIT_PAGER, "cat");
  assert.equal(spawned.env?.GIT_TERMINAL_PROMPT, "0");
  assert.equal(spawned.env?.NO_COLOR, "1");
  assert.equal(spawned.env?.TERM, "dumb");
  assert.equal(spawned.env?.DSH_HOME, undefined);
  assert.equal(spawned.env?.DSH_SESSION_ID, "active-session-id");
  assert.equal(spawned.env?.ZDOTDIR, undefined);
  assert.equal(harness.warnings.length, 1);
  assert.match(harness.warnings[0] ?? "", /direnv notice/);
});

test("MetisUserShellExecutor supports plain-object mock ctx and allows spec.env to override model-safe defaults", async (t) => {
  const harness = createExecutorHarness({
    resolverMode: "plain-object",
    internals: {
      platform: "linux",
      env: { PATH: "/usr/bin", SHELL: "/bin/bash" },
    },
    metisEnvResolver: {
      async resolveProjectEnv() {
        return {
          env: {
            PATH: "/opt/venv/bin:/usr/bin",
            VIRTUAL_ENV: "/opt/venv",
          },
          shell: resolveUserShell({
            platform: "linux",
            shellOverride: "/usr/bin/fish",
          }),
        };
      },
    },
  });
  t.after(() => harness.dispose());

  const spec = harness.executor.resolve({
    command: "python --version",
    workdir: "/work/py-proj",
    env: { PAGER: "less" },
  });
  await (await harness.executor.execute(spec)).result();

  const spawned = harness.spawnCalls[0]!;
  // Fish avoids -i side effects and runs `-c` directly; no ZDOTDIR.
  assert.deepEqual(spawned.argv, ["/usr/bin/fish", "-c", "python --version"]);
  assert.equal(spawned.env?.PATH, "/opt/venv/bin:/usr/bin");
  assert.equal(spawned.env?.VIRTUAL_ENV, "/opt/venv");
  assert.equal(spawned.env?.PAGER, "less");
  assert.equal(spawned.env?.ZDOTDIR, undefined);
});

test("MetisUserShellExecutor sets ZDOTDIR and writable scratch root ONLY when active resolved shell is zsh", async (t) => {
  const fakeHome = mkdtempSync(join(tmpdir(), "metis-zsh-home-"));
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
  writeFileSync(join(fakeHome, ".zshrc"), "# test zshrc\n", "utf8");

  let nextShell = resolveUserShell({
    platform: "linux",
    shellOverride: "/bin/bash",
  });

  const harness = createExecutorHarness({
    defaultMode: "workspace-write",
    resolverMode: "cordis-proxy",
    internals: {
      platform: "linux",
      homeDir: fakeHome,
      env: {
        PATH: "/usr/bin",
        HOME: fakeHome,
        SHELL: "/bin/zsh",
      },
    },
    metisEnvResolver: {
      async resolveProjectEnv() {
        return {
          env: { PATH: "/usr/bin", HOME: fakeHome },
          shell: nextShell,
        };
      },
    },
  });
  t.after(() => harness.dispose());

  // 1. Run with bash override even though host default was zsh -> NO ZDOTDIR, NO extra writable root.
  const bashSpec = harness.executor.resolve({
    command: "echo bash",
    workdir: "/work/proj",
  });
  await (await harness.executor.execute(bashSpec)).result();
  assert.equal(harness.spawnCalls[0]?.env?.ZDOTDIR, undefined);
  assert.equal(
    harness.confineCalls[0]?.policy.mode === "workspace-write"
      ? harness.confineCalls[0].policy.additionalWritableRoots
      : undefined,
    undefined,
  );

  // 2. Run with fish -> still NO ZDOTDIR, NO extra writable root.
  nextShell = resolveUserShell({
    platform: "linux",
    shellOverride: "/usr/bin/fish",
  });
  const fishSpec = harness.executor.resolve({
    command: "echo fish",
    workdir: "/work/proj",
  });
  await (await harness.executor.execute(fishSpec)).result();
  assert.equal(harness.spawnCalls[1]?.env?.ZDOTDIR, undefined);
  assert.equal(
    harness.confineCalls[1]?.policy.mode === "workspace-write"
      ? harness.confineCalls[1].policy.additionalWritableRoots
      : undefined,
    undefined,
  );

  // 3. Switch to zsh -> lazily prepares ZDOTDIR, symlinks .zshrc, and adds scratch root to workspace-write policy.
  nextShell = resolveUserShell({
    platform: "linux",
    shellOverride: "/bin/zsh",
  });
  const zshSpec = harness.executor.resolve({
    command: "echo zsh",
    workdir: "/work/proj",
  });
  await (await harness.executor.execute(zshSpec)).result();
  const zdotdir = harness.spawnCalls[2]?.env?.ZDOTDIR;
  assert.ok(zdotdir, "expected ZDOTDIR to be set for zsh");
  assert.equal(lstatSync(join(zdotdir, ".zshrc")).isSymbolicLink(), true);
  const zshPolicy = harness.confineCalls[2]?.policy;
  assert.equal(zshPolicy?.mode, "workspace-write");
  assert.ok(
    zshPolicy?.additionalWritableRoots?.some((root) => zdotdir.startsWith(root)),
    "expected scratch root in additionalWritableRoots for zsh",
  );

  // Disposing cleans up the scratch directory.
  harness.dispose();
  assert.equal(existsSync(zdotdir), false);
});

test("MetisUserShellExecutor gracefully handles absent or throwing metisEnvResolver on a Cordis proxy", async (t) => {
  const absentHarness = createExecutorHarness({
    resolverMode: "absent-cordis-proxy",
    internals: {
      platform: "linux",
      env: { PATH: "/usr/bin", SHELL: "/bin/dash" },
    },
  });
  t.after(() => absentHarness.dispose());

  const dashSpec = absentHarness.executor.resolve({
    command: "echo dash",
    workdir: "/work/proj",
  });
  await (await absentHarness.executor.execute(dashSpec)).result();
  assert.deepEqual(absentHarness.spawnCalls[0]?.argv, [
    "/bin/dash",
    "-c",
    "echo dash",
  ]);
  assert.equal(absentHarness.spawnCalls[0]?.env?.ZDOTDIR, undefined);

  const throwingHarness = createExecutorHarness({
    resolverMode: "cordis-proxy",
    internals: {
      platform: "linux",
      env: { PATH: "/usr/bin", SHELL: "/bin/bash" },
    },
    metisEnvResolver: {
      async resolveProjectEnv() {
        throw new Error("direnv crashed");
      },
    },
  });
  t.after(() => throwingHarness.dispose());

  const bashSpec = throwingHarness.executor.resolve({
    command: "echo fallback",
    workdir: "/work/proj",
  });
  await (await throwingHarness.executor.execute(bashSpec)).result();
  assert.deepEqual(throwingHarness.spawnCalls[0]?.argv, [
    "/bin/bash",
    "-ic",
    "echo fallback",
  ]);
  assert.equal(throwingHarness.warnings.length, 1);
  assert.match(throwingHarness.warnings[0] ?? "", /direnv crashed/);
});

test("MetisUserShellExecutor formats pwsh and cmd invocations cleanly without ZDOTDIR", async (t) => {
  let nextShell = resolveUserShell({
    platform: "win32",
    shellOverride: "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
  });
  const harness = createExecutorHarness({
    resolverMode: "cordis-proxy",
    internals: {
      platform: "win32",
      env: { PATH: "C:\\Windows\\System32" },
    },
    metisEnvResolver: {
      async resolveProjectEnv() {
        return {
          env: { PATH: "C:\\Tools;C:\\Windows\\System32", FOO: "bar" },
          shell: nextShell,
        };
      },
    },
  });
  t.after(() => harness.dispose());

  const pwshSpec = harness.executor.resolve({
    command: "Get-Location",
    workdir: "C:\\work\\proj",
  });
  await (await harness.executor.execute(pwshSpec)).result();
  assert.equal(
    harness.spawnCalls[0]?.argv[0],
    "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
  );
  assert.deepEqual(harness.spawnCalls[0]?.argv.slice(1, 5), [
    "-NoLogo",
    "-NoProfile",
    "-NonInteractive",
    "-Command",
  ]);
  assert.match(harness.spawnCalls[0]?.argv[5] ?? "", /Get-Location$/);
  assert.equal(harness.spawnCalls[0]?.env?.FOO, "bar");
  assert.equal(harness.spawnCalls[0]?.env?.GIT_TERMINAL_PROMPT, "0");
  assert.equal(harness.spawnCalls[0]?.env?.ZDOTDIR, undefined);
  assert.equal(
    Object.prototype.hasOwnProperty.call(harness.spawnCalls[0]?.env, "TERM"),
    true,
  );
  assert.equal(harness.spawnCalls[0]?.env?.TERM, undefined);

  nextShell = resolveUserShell({
    platform: "win32",
    shellOverride: "C:\\Windows\\System32\\cmd.exe",
  });
  const cmdSpec = harness.executor.resolve({
    command: "dir",
    workdir: "C:\\work\\proj",
  });
  await (await harness.executor.execute(cmdSpec)).result();
  assert.deepEqual(harness.spawnCalls[1]?.argv, [
    "C:\\Windows\\System32\\cmd.exe",
    "/d",
    "/s",
    "/c",
    "dir",
  ]);
  assert.equal(harness.spawnCalls[1]?.env?.ZDOTDIR, undefined);
  assert.equal(
    Object.prototype.hasOwnProperty.call(harness.spawnCalls[1]?.env, "TERM"),
    true,
  );
  assert.equal(harness.spawnCalls[1]?.env?.TERM, undefined);

  // Explicit spec.env.TERM still wins on Windows shells.
  const cmdWithTermSpec = harness.executor.resolve({
    command: "echo %TERM%",
    workdir: "C:\\work\\proj",
    env: { TERM: "xterm-256color" },
  });
  await (await harness.executor.execute(cmdWithTermSpec)).result();
  assert.equal(harness.spawnCalls[2]?.env?.TERM, "xterm-256color");
});

test("MetisUserShellExecutor emits explicit undefined tombstones for unset ambient env vars and always strips DIRENV_DIFF", async (t) => {
  const harness = createExecutorHarness({
    resolverMode: "cordis-proxy",
    internals: {
      platform: "linux",
      env: {
        PATH: "/usr/bin",
        HOME: "/home/tester",
        SHELL: "/bin/bash",
        FOO: "ambient-foo-to-unset",
        BAR: "ambient-bar-explicit-undefined",
        KEEP: "still-here",
        DIRENV_DIFF: "eJz-ambient-diff-must-never-leak",
        DSH_SESSION_ID: "ambient-dsh-ignored",
      },
    },
    metisEnvResolver: {
      async resolveProjectEnv(opts) {
        // Simulate `.envrc` running `unset FOO` (omitted) and `BAR: undefined`,
        // plus a misbehaving resolver trying to pass DIRENV_DIFF through.
        return {
          env: {
            PATH: opts.baseEnv?.PATH,
            HOME: opts.baseEnv?.HOME,
            SHELL: opts.baseEnv?.SHELL,
            KEEP: "still-here",
            BAR: undefined,
            DIRENV_DIFF: "eJz-resolver-diff-must-never-leak",
          },
          shell: resolveUserShell({
            platform: "linux",
            shellOverride: "/bin/bash",
          }),
        };
      },
    },
  });
  t.after(() => harness.dispose());

  const spec = harness.executor.resolve({
    command: "env",
    workdir: "/work/repo-unset",
  });
  await (await harness.executor.execute(spec)).result();

  const spawnedEnv = harness.spawnCalls[0]?.env;
  assert.ok(spawnedEnv);
  assert.equal(spawnedEnv.KEEP, "still-here");

  // Unset ambient variables carry explicit `undefined` tombstones so
  // `childEnv` removes them from `scrubbedParentEnv()`.
  assert.equal(Object.prototype.hasOwnProperty.call(spawnedEnv, "FOO"), true);
  assert.equal(spawnedEnv.FOO, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(spawnedEnv, "BAR"), true);
  assert.equal(spawnedEnv.BAR, undefined);

  // DIRENV_DIFF is always defensively tombstoned.
  assert.equal(
    Object.prototype.hasOwnProperty.call(spawnedEnv, "DIRENV_DIFF"),
    true,
  );
  assert.equal(spawnedEnv.DIRENV_DIFF, undefined);

  // Ambient DSH_* variables are never emitted into effectiveSpec.env tombstones.
  assert.equal(
    Object.prototype.hasOwnProperty.call(spawnedEnv, "DSH_SESSION_ID"),
    false,
  );
});

test("metis-user-shell-tool adapts shell tool using optional metisEnvResolver override via Cordis ctx.get()", () => {
  if (process.platform === "win32") return;
  let listener: ((payload: { readonly agent?: unknown }) => void) | undefined;
  const registered: Array<{ readonly name: string; readonly description: string }> = [];
  const restricted: Array<{ readonly deny?: readonly string[] }> = [];

  const services = new Map<string, unknown>([
    [
      "metisEnvResolver",
      {
        getResolvedShell: () =>
          resolveUserShell({
            platform: "linux",
            shellOverride: "/usr/bin/fish",
          }),
      },
    ],
  ]);

  const strictCtx = new Proxy(
    {
      on(event: string, fn: (payload: { readonly agent?: unknown }) => void) {
        if (event === "agent/created") listener = fn;
      },
      get: (key: string) => services.get(key),
    },
    {
      get(target, prop, receiver) {
        if (prop === "on" || prop === "get" || typeof prop === "symbol") {
          return Reflect.get(target, prop, receiver);
        }
        throw new Error(`cannot get property "${String(prop)}" without inject`);
      },
    },
  );

  applyUserShellTool(strictCtx as Parameters<typeof applyUserShellTool>[0]);
  assert.ok(listener);

  listener({
    agent: {
      ctx: {
        tools: {
          get: (name: string) =>
            name === "bash"
              ? {
                  name: "bash",
                  description:
                    "Execute a bash command. Each call runs in a fresh shell; pass workdir.",
                }
              : undefined,
          register: (def: { readonly name: string; readonly description: string }) => {
            registered.push(def);
            return () => {};
          },
          restrict: (filter: { readonly deny?: readonly string[] }) => {
            restricted.push(filter);
            return () => {};
          },
        },
      },
    },
  });

  assert.equal(registered.length, 1);
  assert.equal(registered[0]?.name, "fish");
  assert.match(registered[0]?.description ?? "", /fish -c/);
  assert.deepEqual(restricted, [{ deny: ["bash"] }]);
});
