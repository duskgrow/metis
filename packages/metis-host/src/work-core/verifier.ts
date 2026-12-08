import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";

import { AsyncCommandExecutor, GitVcsProbe } from "./git-probe.js";
import { systemClock } from "./interfaces.js";
import type {
  Clock,
  CommandExecutionInput,
  CommandExecutionOutput,
  CommandExecutor,
  VcsProbe,
  VerificationInput,
  Verifier,
} from "./interfaces.js";
import type { GitDiffSummary, VerificationResult, VerificationSpec } from "./types.js";

const DEFAULT_TIMEOUT_SEC = 300;
const SUMMARY_MAX_CHARS = 2048;
const SUMMARY_HEAD_LINES = 5;
const SUMMARY_TAIL_LINES = 15;
const MAX_REPORTED_DIRTY_PATHS = 20;

const UNBORN_HEAD_RE = /unborn|needed a single revision|unknown revision|ambiguous argument 'HEAD'/i;

export interface DefaultVerifierOptions {
  executor?: CommandExecutor;
  vcs?: VcsProbe;
  clock?: Clock;
  defaultTimeoutSec?: number;
}

function extractSpecCommand(spec: VerificationSpec): string | null {
  switch (spec.kind) {
    case "command":
      return spec.run;
    case "git":
      return spec.command ?? null;
    case "none":
    case "artifact":
      return null;
  }
}

function formatErrorReason(error: unknown): string {
  if (error instanceof Error) {
    return error.message.length > 0 ? error.message : error.name;
  }
  return String(error);
}

function resolveOutputSha256(output: CommandExecutionOutput): string {
  const candidate = (output as { outputSha256?: unknown }).outputSha256;
  if (typeof candidate === "string" && candidate.length > 0) {
    return candidate;
  }
  return createHash("sha256").update(output.combinedOutput).digest("hex");
}

function truncateTextHeadTail(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const headChars = Math.floor(maxChars * 0.3);
  const tailChars = Math.max(0, maxChars - headChars - 32);
  return `${text.slice(0, headChars)}\n... (output truncated) ...\n${text.slice(text.length - tailChars)}`;
}

function summarizeCommandOutput(
  output: CommandExecutionOutput,
  timeoutSec: number,
): string {
  const headerParts: string[] = [];
  if (output.timedOut) {
    headerParts.push(`Command timed out after ${timeoutSec}s.`);
  } else if (output.exitCode !== 0) {
    const codeDesc = output.exitCode !== null
      ? `exit code ${output.exitCode}`
      : "no exit code";
    const signalDesc = output.signal !== null ? ` (signal ${output.signal})` : "";
    headerParts.push(`Command failed with ${codeDesc}${signalDesc}.`);
  }

  const rawText = (
    output.combinedOutput.length > 0
      ? output.combinedOutput
      : [output.stderr, output.stdout].filter((s) => s.length > 0).join("\n")
  ).trim();

  if (rawText.length === 0) {
    return headerParts.length > 0
      ? headerParts.join(" ")
      : "Command passed (exit code 0).";
  }

  const lines = rawText.split(/\r?\n/);
  let body: string;
  if (lines.length <= SUMMARY_HEAD_LINES + SUMMARY_TAIL_LINES) {
    body = lines.join("\n");
  } else {
    const head = lines.slice(0, SUMMARY_HEAD_LINES);
    const tail = lines.slice(lines.length - SUMMARY_TAIL_LINES);
    const omitted = lines.length - head.length - tail.length;
    body = `${head.join("\n")}\n... (${omitted} lines omitted) ...\n${tail.join("\n")}`;
  }

  const combined = headerParts.length > 0
    ? `${headerParts.join(" ")}\n${body}`
    : body;

  return truncateTextHeadTail(combined, SUMMARY_MAX_CHARS);
}

export class DefaultVerifier implements Verifier {
  private readonly executor: CommandExecutor;
  private readonly vcs: VcsProbe;
  private readonly clock: Clock;
  private readonly defaultTimeoutSec: number;

  constructor(options: DefaultVerifierOptions = {}) {
    this.clock = options.clock ?? systemClock;
    this.executor = options.executor
      ?? new AsyncCommandExecutor({ clock: this.clock });
    this.vcs = options.vcs ?? new GitVcsProbe();
    this.defaultTimeoutSec = options.defaultTimeoutSec ?? DEFAULT_TIMEOUT_SEC;
  }

  async verify(input: VerificationInput): Promise<VerificationResult> {
    const startedDate = this.clock.now();
    const startedAt = startedDate.toISOString();

    try {
      switch (input.spec.kind) {
        case "none":
          return {
            status: "passed",
            kind: "none",
            command: null,
            exitCode: null,
            durationMs: 0,
            outputSummary: "No verification required.",
            outputSha256: null,
            gitDiffSummary: null,
            startedAt,
            finishedAt: startedAt,
          };

        case "artifact":
          return this.verifyArtifact(input, input.spec, startedDate, startedAt);

        case "command":
          return await this.verifyCommand(
            input,
            input.spec,
            startedDate,
            startedAt,
          );

        case "git":
          return await this.verifyGit(
            input,
            input.spec,
            startedDate,
            startedAt,
          );

        default: {
          const exhaustive: never = input.spec;
          return this.buildErrorResult(
            "none",
            null,
            `Unsupported verification spec: ${String(exhaustive)}`,
            startedDate,
            startedAt,
          );
        }
      }
    } catch (error: unknown) {
      return this.buildErrorResult(
        input.spec.kind,
        extractSpecCommand(input.spec),
        formatErrorReason(error),
        startedDate,
        startedAt,
      );
    }
  }

  private buildErrorResult(
    kind: VerificationResult["kind"],
    command: string | null,
    reason: string,
    startedDate: Date,
    startedAt: string,
    gitDiffSummary: GitDiffSummary | null = null,
  ): VerificationResult {
    const finishedDate = this.clock.now();
    return {
      status: "error",
      kind,
      command,
      exitCode: null,
      durationMs: Math.max(0, finishedDate.getTime() - startedDate.getTime()),
      outputSummary: reason,
      outputSha256: null,
      gitDiffSummary,
      startedAt,
      finishedAt: finishedDate.toISOString(),
    };
  }

  private verifyArtifact(
    input: VerificationInput,
    spec: Extract<VerificationSpec, { kind: "artifact" }>,
    startedDate: Date,
    startedAt: string,
  ): VerificationResult {
    const minCount = spec.minCount ?? 1;
    const requiredNames = spec.requiredNames ?? [];
    const presentNames = new Set(input.artifacts.map((a) => a.name));
    const missingNames = requiredNames.filter((name) => !presentNames.has(name));
    const countShortfall = input.artifacts.length < minCount;

    const finishedDate = this.clock.now();
    const durationMs = Math.max(
      0,
      finishedDate.getTime() - startedDate.getTime(),
    );

    if (!countShortfall && missingNames.length === 0) {
      return {
        status: "passed",
        kind: "artifact",
        command: null,
        exitCode: null,
        durationMs,
        outputSummary: `Verified ${input.artifacts.length} artifact(s).`,
        outputSha256: null,
        gitDiffSummary: null,
        startedAt,
        finishedAt: finishedDate.toISOString(),
      };
    }

    const failures: string[] = [];
    if (countShortfall) {
      failures.push(
        `Expected at least ${minCount} artifact(s), found ${input.artifacts.length}.`,
      );
    }
    if (missingNames.length > 0) {
      failures.push(
        `Missing required artifact(s): ${missingNames.join(", ")}.`,
      );
    }

    return {
      status: "failed",
      kind: "artifact",
      command: null,
      exitCode: null,
      durationMs,
      outputSummary: failures.join(" "),
      outputSha256: null,
      gitDiffSummary: null,
      startedAt,
      finishedAt: finishedDate.toISOString(),
    };
  }

  private async verifyCommand(
    input: VerificationInput,
    spec: Extract<VerificationSpec, { kind: "command" }>,
    startedDate: Date,
    startedAt: string,
  ): Promise<VerificationResult> {
    if (spec.run.trim().length === 0) {
      return this.buildErrorResult(
        "command",
        spec.run,
        "Command verification spec has an empty run command.",
        startedDate,
        startedAt,
      );
    }

    const cwdResult = this.resolveCommandCwd(input.space.rootPath, spec.cwd);
    if (!cwdResult.ok) {
      return this.buildErrorResult(
        "command",
        spec.run,
        cwdResult.reason,
        startedDate,
        startedAt,
      );
    }

    const timeoutSec = spec.timeoutSec ?? this.defaultTimeoutSec;
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
      return this.buildErrorResult(
        "command",
        spec.run,
        `Invalid command verification timeoutSec: ${String(timeoutSec)}.`,
        startedDate,
        startedAt,
      );
    }

    const execInput: CommandExecutionInput = {
      command: spec.run,
      cwd: cwdResult.cwd,
      timeoutMs: Math.round(timeoutSec * 1000),
    };
    if (input.signal !== undefined) {
      execInput.signal = input.signal;
    }

    const execOutput = await this.executor.execute(execInput);
    const finishedDate = this.clock.now();
    const wallDurationMs = Math.max(
      0,
      finishedDate.getTime() - startedDate.getTime(),
    );
    const durationMs = wallDurationMs > 0
      ? wallDurationMs
      : execOutput.durationMs;

    const passed = execOutput.exitCode === 0 && !execOutput.timedOut;
    return {
      status: passed ? "passed" : "failed",
      kind: "command",
      command: spec.run,
      exitCode: execOutput.exitCode,
      durationMs,
      outputSummary: summarizeCommandOutput(execOutput, timeoutSec),
      outputSha256: resolveOutputSha256(execOutput),
      gitDiffSummary: null,
      startedAt,
      finishedAt: finishedDate.toISOString(),
    };
  }

  private resolveCommandCwd(
    spaceRootPath: string | null,
    specCwd: string | undefined,
  ): { ok: true; cwd: string } | { ok: false; reason: string } {
    const trimmedRoot = spaceRootPath?.trim() ?? "";
    const trimmedSpecCwd = specCwd?.trim() ?? "";

    if (trimmedSpecCwd.length > 0) {
      if (isAbsolute(trimmedSpecCwd)) {
        return { ok: true, cwd: trimmedSpecCwd };
      }
      if (trimmedRoot.length > 0) {
        return { ok: true, cwd: resolve(trimmedRoot, trimmedSpecCwd) };
      }
      return {
        ok: false,
        reason: `Cannot resolve relative cwd "${specCwd}" without a space rootPath.`,
      };
    }

    if (trimmedRoot.length > 0) {
      return { ok: true, cwd: trimmedRoot };
    }

    return {
      ok: false,
      reason: "Command verification requires either space.rootPath or an absolute spec.cwd.",
    };
  }

  private async verifyGit(
    input: VerificationInput,
    spec: Extract<VerificationSpec, { kind: "git" }>,
    startedDate: Date,
    startedAt: string,
  ): Promise<VerificationResult> {
    const command = spec.command ?? null;

    if (
      input.space.kind !== "git"
      || input.space.rootPath === null
      || input.space.rootPath.trim().length === 0
    ) {
      return this.buildErrorResult(
        "git",
        command,
        "Git verification requires a git space with a valid rootPath.",
        startedDate,
        startedAt,
      );
    }

    const root = input.space.rootPath;

    let head = "";
    try {
      const rawHead = await this.vcs.headCommit(root);
      head = typeof rawHead === "string" ? rawHead.trim() : "";
    } catch (error: unknown) {
      const reason = formatErrorReason(error);
      if (UNBORN_HEAD_RE.test(reason)) {
        const finishedDate = this.clock.now();
        return {
          status: "failed",
          kind: "git",
          command,
          exitCode: null,
          durationMs: Math.max(
            0,
            finishedDate.getTime() - startedDate.getTime(),
          ),
          outputSummary: "Git repository has no commits yet (unborn HEAD).",
          outputSha256: null,
          gitDiffSummary: null,
          startedAt,
          finishedAt: finishedDate.toISOString(),
        };
      }
      throw error;
    }

    if (head.length === 0) {
      const finishedDate = this.clock.now();
      return {
        status: "failed",
        kind: "git",
        command,
        exitCode: null,
        durationMs: Math.max(0, finishedDate.getTime() - startedDate.getTime()),
        outputSummary: "Git repository has no commits yet (unborn HEAD).",
        outputSha256: null,
        gitDiffSummary: null,
        startedAt,
        finishedAt: finishedDate.toISOString(),
      };
    }

    if (!spec.allowDirty) {
      const dirty = await this.vcs.dirtyPaths(root);
      if (dirty.length > 0) {
        const shown = dirty.slice(0, MAX_REPORTED_DIRTY_PATHS);
        const remaining = dirty.length - shown.length;
        const suffix = remaining > 0 ? ` (+${remaining} more)` : "";
        const finishedDate = this.clock.now();
        return {
          status: "failed",
          kind: "git",
          command,
          exitCode: null,
          durationMs: Math.max(
            0,
            finishedDate.getTime() - startedDate.getTime(),
          ),
          outputSummary: `Working tree has uncommitted changes (${dirty.length}): ${shown.join(", ")}${suffix}`,
          outputSha256: null,
          gitDiffSummary: null,
          startedAt,
          finishedAt: finishedDate.toISOString(),
        };
      }
    }

    const baseBranch = input.space.integrationBranch ?? "";
    const rawDiffSummary = await this.vcs.diffSummary(root, baseBranch);

    if (spec.command === undefined) {
      const finishedDate = this.clock.now();
      const gitDiffSummary: GitDiffSummary = {
        ...rawDiffSummary,
        isolated: false,
      };
      return {
        status: "passed",
        kind: "git",
        command: null,
        exitCode: null,
        durationMs: Math.max(0, finishedDate.getTime() - startedDate.getTime()),
        outputSummary: `Git verification passed at ${
          head.slice(0, 12)
        } (${gitDiffSummary.filesChanged} file(s) changed, +${gitDiffSummary.insertions}/-${gitDiffSummary.deletions}).`,
        outputSha256: null,
        gitDiffSummary,
        startedAt,
        finishedAt: finishedDate.toISOString(),
      };
    }

    if (spec.command.trim().length === 0) {
      return this.buildErrorResult(
        "git",
        spec.command,
        "Git verification spec has an empty command.",
        startedDate,
        startedAt,
        { ...rawDiffSummary, isolated: false },
      );
    }

    const timeoutSec = spec.timeoutSec ?? this.defaultTimeoutSec;
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) {
      return this.buildErrorResult(
        "git",
        spec.command,
        `Invalid git verification timeoutSec: ${String(timeoutSec)}.`,
        startedDate,
        startedAt,
        { ...rawDiffSummary, isolated: false },
      );
    }

    const isolated = spec.isolated !== false;
    const timeoutMs = Math.round(timeoutSec * 1000);
    const runCommand = spec.command;

    const executeInDir = async (
      cwd: string,
    ): Promise<CommandExecutionOutput> => {
      const execInput: CommandExecutionInput = {
        command: runCommand,
        cwd,
        timeoutMs,
      };
      if (input.signal !== undefined) {
        execInput.signal = input.signal;
      }
      return await this.executor.execute(execInput);
    };

    const execOutput = isolated
      ? await this.vcs.withIsolatedWorktree(root, head, executeInDir)
      : await executeInDir(root);

    const finishedDate = this.clock.now();
    const wallDurationMs = Math.max(
      0,
      finishedDate.getTime() - startedDate.getTime(),
    );
    const durationMs = wallDurationMs > 0
      ? wallDurationMs
      : execOutput.durationMs;

    const gitDiffSummary: GitDiffSummary = {
      ...rawDiffSummary,
      isolated,
    };

    const passed = execOutput.exitCode === 0 && !execOutput.timedOut;
    return {
      status: passed ? "passed" : "failed",
      kind: "git",
      command: runCommand,
      exitCode: execOutput.exitCode,
      durationMs,
      outputSummary: summarizeCommandOutput(execOutput, timeoutSec),
      outputSha256: resolveOutputSha256(execOutput),
      gitDiffSummary,
      startedAt,
      finishedAt: finishedDate.toISOString(),
    };
  }
}
