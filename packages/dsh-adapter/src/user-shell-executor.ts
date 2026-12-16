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
  buildUserShellArgv,
  detectUserShell,
  type UserShellDescriptor,
} from "./user-shell.ts";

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

interface UserShellServices {
  readonly subprocess: SubprocessServiceLike;
  readonly sandbox: SandboxServiceLike;
  readonly sandboxPolicy: SandboxPolicyServiceLike;
}

function servicesOf(ctx: unknown): UserShellServices {
  return ctx as UserShellServices;
}

const ZSH_STARTUP_FILES = [
  ".zshenv",
  ".zprofile",
  ".zshrc",
  ".zlogin",
  ".zlogout",
] as const;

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
 * POSIX `ctx.shell` provider that spawns the user's own shell directly
 * (`<shell> -i -c <command>`) instead of hardcoding `bash -c`, while keeping
 * the upstream sandbox confinement, denial classification, timeout, output
 * cap, and background-process semantics.
 */
export default class MetisUserShellExecutor extends LocalBashExecutor {
  static inject = ["subprocess", "sandbox", "sandboxPolicy"];

  private readonly mode: SandboxMode;
  private readonly shell: UserShellDescriptor;
  private readonly processFacts = new Map<ShellProcess, ConfinementFacts>();
  private readonly scratchDir: string;
  private readonly zshZdotdir: string | undefined;

  constructor(ctx: Context, config: BashExecutorConfig) {
    super(ctx, config);
    const context = servicesOf(ctx);
    this.mode = context.sandboxPolicy.defaultMode;
    this.shell = detectUserShell();
    this.scratchDir = mkdtempSync(join(tmpdir(), "metis-shell-"));
    this.zshZdotdir = this.prepareZshZdotdir();
    (
      ctx as unknown as {
        effect?: (fn: () => () => void, label: string) => unknown;
      }
    ).effect?.(
      () => () => {
        rmSync(this.scratchDir, { recursive: true, force: true });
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
    const policy = this.withScratchRoot(rawPolicy);
    const effectiveSpec = this.withShellEnvironment(spec);
    if (policy.mode === "danger-full-access") {
      const fullMode = policy.mode;
      const ex = await this.executeArgv(effectiveSpec, (signal) =>
        this.shellArgv(effectiveSpec.command, signal),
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
        const argv = await this.shellArgv(effectiveSpec.command, signal);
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

  private prepareZshZdotdir(): string | undefined {
    if (this.shell.id !== "zsh") return undefined;
    const sourceDir = resolve(
      process.env.ZDOTDIR?.trim() || process.env.HOME?.trim() || homedir(),
    );
    const zdotdir = join(this.scratchDir, "zsh-zdotdir");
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
    return zdotdir;
  }

  /**
   * zsh's compinit writes its completion dump under `$ZDOTDIR/.zcompdump`.
   * Keeping ZDOTDIR in a writable scratch directory while symlinking the
   * user's real startup files preserves their rc loading and avoids
   * sandbox-denied compdump writes into a read-only `$HOME`.
   */
  private withShellEnvironment(spec: ShellExecSpec): ShellExecSpec {
    if (this.zshZdotdir === undefined) return spec;
    return {
      ...spec,
      env: { ...(spec.env ?? {}), ZDOTDIR: this.zshZdotdir },
    };
  }

  private withScratchRoot(
    policy: SandboxExecutionPolicy,
  ): SandboxExecutionPolicy {
    if (policy.mode !== "workspace-write") return policy;
    const roots = policy.additionalWritableRoots ?? [];
    if (roots.includes(this.scratchDir)) return policy;
    return {
      ...policy,
      additionalWritableRoots: [...roots, this.scratchDir],
    };
  }

  private async shellArgv(
    command: string,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const context = servicesOf(this.ctx);
    const executable = await context.subprocess.resolveExecutable(
      this.shell.shellPath,
      undefined,
      signal,
    );
    return buildUserShellArgv(executable, command);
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
