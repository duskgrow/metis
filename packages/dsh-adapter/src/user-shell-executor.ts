import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import {
  ENV_OVERRIDES,
  LocalBashExecutor,
  type Config as BashExecutorConfig,
} from "@deepseek-ai/dsh-bash-local";
import {
  SandboxUnavailableError,
  classifyRunnerFailure,
  isRunnerSpawnFailure,
  matchesSignature,
  type ConfinedArgv,
  type ConfinedSandboxMode,
  type RunnerFailureRule,
  type SandboxEnforcement,
  type SandboxExecutionPolicy,
  type SandboxMode,
  type SandboxPolicy,
} from "@deepseek-ai/dsh-sandbox";
import type {
  ShellExecRequest,
  ShellExecSpec,
  ShellExecution,
  ShellProcess,
  ShellRunResult,
} from "@deepseek-ai/dsh-shell";
import {
  buildShellExecArgv,
  resolveUserShell,
  type ResolvedUserShell,
} from "./user-shell.ts";

export interface MetisResolvedProjectEnv {
  env: NodeJS.ProcessEnv;
  shell?: ResolvedUserShell;
  warnings?: string[];
}

export interface MetisProjectEnvResolverLike {
  resolveProjectEnv(options: {
    cwd: string;
    baseEnv?: NodeJS.ProcessEnv;
  }): Promise<MetisResolvedProjectEnv>;
}

export interface MetisUserShellExecutorInternals {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly pathExists?: (candidate: string) => boolean;
}

interface SandboxPolicyServiceLike {
  readonly defaultMode: SandboxMode;
  resolve(): SandboxExecutionPolicy;
}

interface SubprocessServiceLike {
  resolveExecutable(
    command: string,
    env?: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<string>;
}

interface SandboxServiceLike {
  confine(
    argv: readonly string[],
    policy: SandboxPolicy,
    signal?: AbortSignal,
  ): Promise<ConfinedArgv>;
}

interface LoggerLike {
  warn?: (...args: unknown[]) => void;
}

interface UserShellServices {
  readonly subprocess: SubprocessServiceLike;
  readonly sandbox: SandboxServiceLike;
  readonly sandboxPolicy: SandboxPolicyServiceLike;
}

function servicesOf(ctx: unknown): UserShellServices {
  return ctx as UserShellServices;
}

function getOptionalCtxService<T>(ctx: unknown, key: string): T | undefined {
  if (!ctx || typeof ctx !== "object") return undefined;
  const record = ctx as Record<string, unknown> & {
    get?: (name: string) => unknown;
  };
  if (typeof record.get === "function") {
    try {
      const value = record.get(key);
      if (value !== undefined) return value as T;
    } catch {
      // fall through to plain object check for unit-test mocks
    }
  }
  try {
    return record[key] as T | undefined;
  } catch {
    return undefined;
  }
}

const ZSH_STARTUP_FILES = [
  ".zshenv",
  ".zprofile",
  ".zshrc",
  ".zlogin",
  ".zlogout",
] as const;

const MINIMAL_POSIX_SHELLS = new Set(["sh", "dash", "ash", "nu"]);

const SENSITIVE_ENV_PATTERN = /KEY|PASSWORD|SECRET|TOKEN/i;

const PWSH_ENCODING_PREAMBLE =
  "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $OutputEncoding = [System.Text.UTF8Encoding]::new($false); ";

const MODEL_SAFE_POSIX_ENV_OVERRIDES: Readonly<Record<string, string>> = {
  ...ENV_OVERRIDES,
  GIT_TERMINAL_PROMPT: "0",
};

const MODEL_SAFE_WINDOWS_ENV_OVERRIDES: Readonly<Record<string, string>> = {
  NO_COLOR: "1",
  PAGER: "cat",
  GIT_PAGER: "cat",
  GIT_TERMINAL_PROMPT: "0",
};

function shouldRunShellInteractively(shell: ResolvedUserShell): boolean {
  return shell.dialect === "posix" && !MINIMAL_POSIX_SHELLS.has(shell.basename);
}

function scrubAmbientEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (SENSITIVE_ENV_PATTERN.test(key)) continue;
    if (key.toUpperCase().startsWith("DSH_")) continue;
    if (key === "DIRENV_DIFF") continue;
    clean[key] = value;
  }
  return clean;
}

interface ConfinementFacts {
  readonly mode: SandboxMode;
  readonly enforcement: SandboxEnforcement;
  readonly denialSignatures: readonly string[];
  readonly runnerFailureRules: readonly RunnerFailureRule[];
  readonly runnerProgram: string | undefined;
  readonly workdir: string;
}

function classifyDenial(
  result: {
    readonly exitCode: number | null;
    readonly stderr: { readonly text: string };
  },
  denialSignatures: readonly string[],
): boolean {
  return matchesSignature(
    result.exitCode,
    result.stderr.text,
    denialSignatures,
  );
}

function decorateResult<T extends ShellExecution>(
  execution: T,
  map: (result: ShellRunResult) => ShellRunResult,
  mapError?: (error: unknown) => never,
): T {
  const base = execution.result.bind(execution);
  let decorated: Promise<ShellRunResult> | undefined;
  execution.result = () => {
    decorated ??= base().then(
      (result) => map(result),
      (error: unknown) => {
        if (mapError !== undefined) return mapError(error);
        throw error;
      },
    );
    return decorated;
  };
  return execution;
}

/**
 * `ctx.shell` provider that spawns the resolved user shell directly (supporting
 * dynamic per-project `metisEnvResolver` bindings, `zsh`/`bash`/`fish`/`sh`/
 * `pwsh`/`cmd` dialects, and lazy `zsh`-only `ZDOTDIR` compdump isolation)
 * while keeping upstream sandbox confinement, denial classification, timeout,
 * output cap, and background-process semantics.
 */
export default class MetisUserShellExecutor extends LocalBashExecutor {
  static inject = ["subprocess", "sandbox", "sandboxPolicy"];

  private readonly mode: SandboxMode;
  private readonly internals: MetisUserShellExecutorInternals;
  private readonly defaultShell: ResolvedUserShell;
  private readonly processFacts = new Map<ShellProcess, ConfinementFacts>();
  private scratchDir: string | undefined;
  private readonly zshZdotdirsBySourceDir = new Map<string, string>();

  constructor(
    ctx: Context,
    config: BashExecutorConfig,
    internals?: MetisUserShellExecutorInternals,
  ) {
    super(ctx, config);
    this.internals = internals ?? {};
    const context = servicesOf(ctx);
    this.mode = context.sandboxPolicy.defaultMode;
    this.defaultShell = resolveUserShell({
      platform: this.internals.platform,
      env: this.internals.env,
      pathExists: this.internals.pathExists,
    });
    (
      ctx as unknown as {
        effect?: (fn: () => () => void, label: string) => unknown;
      }
    ).effect?.(
      () => () => {
        if (this.scratchDir !== undefined) {
          rmSync(this.scratchDir, { recursive: true, force: true });
        }
      },
      "metis-user-shell.scratch",
    );
  }

  override get sandboxMode(): SandboxMode {
    return this.mode;
  }

  override resolve(request: ShellExecRequest): ShellExecSpec {
    const context = servicesOf(this.ctx);
    return {
      ...super.resolve(request),
      sandboxPolicy: this.withScratchRoot(
        request.sandboxPolicy ?? context.sandboxPolicy.resolve(),
      ),
    };
  }

  override async execute(spec: ShellExecSpec): Promise<ShellExecution> {
    const rawPolicy = spec.sandboxPolicy;
    if (rawPolicy === undefined) {
      throw new Error("metis-user-shell-executor: sandboxPolicy is required");
    }
    spec.signal?.throwIfAborted();

    const ambientEnv = this.internals.env ?? process.env;
    const baseEnv = scrubAmbientEnv(ambientEnv);
    const resolvedProjectEnv = await this.resolveProjectEnvSafe(
      spec.workdir,
      baseEnv,
    );
    spec.signal?.throwIfAborted();

    const activeShell = resolvedProjectEnv?.shell ?? this.defaultShell;
    const zshZdotdir =
      activeShell.isZsh && spec.env?.ZDOTDIR === undefined
        ? this.prepareZshZdotdir(resolvedProjectEnv?.env ?? baseEnv)
        : undefined;

    const policy = this.withScratchRoot(rawPolicy);
    const effectiveSpec = this.withShellEnvironment(
      spec,
      activeShell,
      ambientEnv,
      baseEnv,
      resolvedProjectEnv?.env,
      zshZdotdir,
    );

    if (policy.mode === "danger-full-access") {
      const fullMode = policy.mode;
      const ex = await this.executeArgv(effectiveSpec, (signal) =>
        this.shellArgv(
          activeShell,
          effectiveSpec.command,
          effectiveSpec.env,
          signal,
        ),
      );
      return decorateResult(ex, (result) => ({
        ...result,
        sandbox: { mode: fullMode, denied: false },
      }));
    }

    const confinedMode = policy.mode as ConfinedSandboxMode;
    let confined: ConfinedArgv | undefined;
    const ex = await this.executeArgv(
      effectiveSpec,
      async (signal) => {
        const argv = await this.shellArgv(
          activeShell,
          effectiveSpec.command,
          effectiveSpec.env,
          signal,
        );
        signal.throwIfAborted();
        const context = servicesOf(this.ctx);
        const prepared = await context.sandbox.confine(
          argv,
          { ...policy, mode: confinedMode },
          signal,
        );
        signal.throwIfAborted();
        confined = prepared;
        return prepared.argv;
      },
      (process) => {
        const facts = confined;
        if (facts === undefined) return;
        this.processFacts.set(process, {
          mode: confinedMode,
          enforcement: facts.enforcement,
          denialSignatures: facts.denialSignatures,
          runnerFailureRules: facts.runnerFailureRules,
          runnerProgram: facts.argv[0],
          workdir: effectiveSpec.workdir,
        });
      },
    );

    return decorateResult(
      ex,
      (result) => {
        const facts = confined;
        if (facts === undefined) {
          return { ...result, sandbox: { mode: confinedMode, denied: false } };
        }
        const runnerFailure = classifyRunnerFailure(
          result.exitCode,
          result.stderr.text,
          facts.runnerFailureRules,
        );
        if (runnerFailure !== undefined) {
          throw new SandboxUnavailableError(confinedMode, runnerFailure.detail);
        }
        return {
          ...result,
          sandbox: {
            mode: confinedMode,
            denied: classifyDenial(result, facts.denialSignatures),
            enforcement: facts.enforcement,
          },
        };
      },
      (error) => {
        if (effectiveSpec.signal?.aborted === true) {
          effectiveSpec.signal.throwIfAborted();
        }
        if (
          confined !== undefined &&
          isRunnerSpawnFailure(error, confined.argv[0], effectiveSpec.workdir)
        ) {
          throw new SandboxUnavailableError(confinedMode, String(error));
        }
        throw error;
      },
    );
  }

  private async resolveProjectEnvSafe(
    cwd: string,
    baseEnv: NodeJS.ProcessEnv,
  ): Promise<MetisResolvedProjectEnv | undefined> {
    const resolver = getOptionalCtxService<MetisProjectEnvResolverLike>(
      this.ctx,
      "metisEnvResolver",
    );
    if (resolver === undefined || typeof resolver.resolveProjectEnv !== "function") {
      return undefined;
    }
    try {
      const resolved = await resolver.resolveProjectEnv({ cwd, baseEnv });
      if (resolved.warnings && resolved.warnings.length > 0) {
        const logger = getOptionalCtxService<LoggerLike>(this.ctx, "logger");
        for (const warning of resolved.warnings) {
          logger?.warn?.(`[metis-user-shell-executor] ${warning}`);
        }
      }
      return resolved;
    } catch (error) {
      const logger = getOptionalCtxService<LoggerLike>(this.ctx, "logger");
      logger?.warn?.(
        `[metis-user-shell-executor] metisEnvResolver.resolveProjectEnv failed; falling back to default shell/env: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return undefined;
    }
  }

  private ensureScratchDir(): string {
    this.scratchDir ??= mkdtempSync(join(tmpdir(), "metis-shell-"));
    return this.scratchDir;
  }

  /**
   * zsh's compinit writes its completion dump under `$ZDOTDIR/.zcompdump`.
   * Keeping ZDOTDIR in a writable scratch directory while symlinking the
   * user's real startup files preserves their rc loading and avoids
   * sandbox-denied compdump writes into a read-only `$HOME`.
   * Runs lazily and exclusively when the active resolved shell is `zsh`.
   */
  private prepareZshZdotdir(sourceEnv: NodeJS.ProcessEnv): string | undefined {
    const sourceDir = resolve(
      sourceEnv.ZDOTDIR?.trim() ||
        sourceEnv.HOME?.trim() ||
        this.internals.homeDir ||
        homedir(),
    );
    const cached = this.zshZdotdirsBySourceDir.get(sourceDir);
    if (cached !== undefined) return cached;

    const scratchRoot = this.ensureScratchDir();
    const slot = this.zshZdotdirsBySourceDir.size;
    const zdotdir = join(
      scratchRoot,
      slot === 0 ? "zsh-zdotdir" : `zsh-zdotdir-${String(slot)}`,
    );
    mkdirSync(zdotdir, { recursive: true });
    for (const name of ZSH_STARTUP_FILES) {
      const source = join(sourceDir, name);
      if (!existsSync(source)) continue;
      const link = join(zdotdir, name);
      try {
        unlinkSync(link);
      } catch {
        // The link does not exist yet on the first run.
      }
      try {
        symlinkSync(source, link);
      } catch {
        return undefined;
      }
    }
    this.zshZdotdirsBySourceDir.set(sourceDir, zdotdir);
    return zdotdir;
  }

  private withShellEnvironment(
    spec: ShellExecSpec,
    activeShell: ResolvedUserShell,
    ambientEnv: NodeJS.ProcessEnv,
    baseEnv: NodeJS.ProcessEnv,
    resolvedEnv: NodeJS.ProcessEnv | undefined,
    zshZdotdir: string | undefined,
  ): ShellExecSpec {
    const isWindowsShell =
      activeShell.dialect === "pwsh" || activeShell.dialect === "cmd";
    const isWindowsEnv =
      isWindowsShell ||
      this.internals.platform === "win32" ||
      (this.internals.platform === undefined && process.platform === "win32");
    const modelSafeOverrides = isWindowsShell
      ? MODEL_SAFE_WINDOWS_ENV_OVERRIDES
      : MODEL_SAFE_POSIX_ENV_OVERRIDES;

    // `@deepseek-ai/dsh-subprocess-local`'s `childEnv(extra)` merges
    // `{ ...scrubbedParentEnv(), ...extra }` and only removes an inherited
    // variable when `extra` carries an explicit `{ KEY: undefined }` tombstone.
    const mergedEnv: Record<string, string | undefined> = {};
    if (resolvedEnv !== undefined) {
      const resolvedPresent = new Set<string>();
      for (const [key, value] of Object.entries(resolvedEnv)) {
        if (value === undefined) continue;
        if (key.toUpperCase().startsWith("DSH_")) continue;
        if (key === "DIRENV_DIFF") continue;
        resolvedPresent.add(isWindowsEnv ? key.toUpperCase() : key);
      }

      const emitAbsentTombstones = (source: NodeJS.ProcessEnv): void => {
        for (const [key, value] of Object.entries(source)) {
          if (value === undefined) continue;
          if (key.toUpperCase().startsWith("DSH_")) continue;
          const lookupKey = isWindowsEnv ? key.toUpperCase() : key;
          if (!resolvedPresent.has(lookupKey)) {
            mergedEnv[key] = undefined;
          }
        }
      };
      emitAbsentTombstones(baseEnv);
      emitAbsentTombstones(ambientEnv);

      for (const [key, value] of Object.entries(resolvedEnv)) {
        if (key.toUpperCase().startsWith("DSH_")) continue;
        if (key === "DIRENV_DIFF") continue;
        mergedEnv[key] = value;
      }
    }
    for (const [key, value] of Object.entries(modelSafeOverrides)) {
      mergedEnv[key] = value;
    }
    // `LocalBashExecutor.spawnSpec` spreads `ENV_OVERRIDES` (which includes
    // `TERM: "dumb"`) before `spec.env`. Explicitly tombstone `TERM` for
    // Windows shells unless the caller supplied `spec.env.TERM`.
    if (isWindowsShell && spec.env?.TERM === undefined) {
      mergedEnv.TERM = undefined;
    }
    if (zshZdotdir !== undefined) {
      mergedEnv.ZDOTDIR = zshZdotdir;
    }
    if (spec.env !== undefined) {
      for (const [key, value] of Object.entries(spec.env)) {
        if (value === undefined) continue;
        mergedEnv[key] = value;
      }
    }
    // Defensively tombstone DIRENV_DIFF so it can never leak into child shells.
    mergedEnv.DIRENV_DIFF = undefined;
    return {
      ...spec,
      env: mergedEnv as Record<string, string>,
    };
  }

  private withScratchRoot(
    policy: SandboxExecutionPolicy,
  ): SandboxExecutionPolicy {
    if (policy.mode !== "workspace-write" || this.scratchDir === undefined) {
      return policy;
    }
    const roots = policy.additionalWritableRoots ?? [];
    if (roots.includes(this.scratchDir)) return policy;
    return {
      ...policy,
      additionalWritableRoots: [...roots, this.scratchDir],
    };
  }

  private async shellArgv(
    shell: ResolvedUserShell,
    command: string,
    env: Readonly<Record<string, string>> | undefined,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const context = servicesOf(this.ctx);
    const executable = await context.subprocess.resolveExecutable(
      shell.executable,
      env,
      signal,
    );
    const interactive = shouldRunShellInteractively(shell);
    const effectiveCommand =
      shell.dialect === "pwsh"
        ? `${PWSH_ENCODING_PREAMBLE}${command}`
        : command;
    return [
      executable,
      ...buildShellExecArgv(shell, effectiveCommand, { interactive }),
    ];
  }

  protected override onProcessDone(
    proc: ShellProcess,
    stderr: string,
    providerRejected: boolean,
    providerError?: unknown,
  ): void {
    const facts = this.processFacts.get(proc);
    if (facts !== undefined) {
      this.processFacts.delete(proc);
      const runnerFailed = providerRejected
        ? isRunnerSpawnFailure(
            providerError,
            facts.runnerProgram,
            facts.workdir,
          )
        : classifyRunnerFailure(
            proc.exitCode,
            stderr,
            facts.runnerFailureRules,
          ) !== undefined;
      proc.sandbox = {
        mode: facts.mode,
        denied:
          !runnerFailed &&
          matchesSignature(proc.exitCode, stderr, facts.denialSignatures),
        enforcement: facts.enforcement,
        ...(runnerFailed ? { runnerFailed } : {}),
      };
    }
    super.onProcessDone(proc, stderr, providerRejected, providerError);
  }
}
