/**
 * The default runner: a shell command executed at the delivery commit.
 *
 * The host may replace this with an isolated worktree or a sandbox; the core
 * only requires that the runner does not inherit the submitting agent's
 * workspace state.
 */

import { spawnSync } from "node:child_process";

import type { CheckSpec, Runner, RunnerResult } from "./types.js";

export class ShellRunner implements Runner {
  run(
    check: CheckSpec,
    options: { root: string; commit: string; timeoutSeconds: number },
  ): RunnerResult {
    const run = check.run ?? "";
    const started = Date.now();
    const result = spawnSync(run, {
      cwd: options.root,
      encoding: "buffer",
      env: process.env,
      maxBuffer: 32 * 1024 * 1024,
      shell: true,
      timeout: options.timeoutSeconds * 1_000,
      windowsHide: true,
    });
    const stdout = result.stdout ?? Buffer.alloc(0);
    const stderr = result.stderr ?? Buffer.alloc(0);
    const text = Buffer.concat([stdout, stderr]).toString("utf8");
    return {
      exitCode: result.status ?? 1,
      output: result.error === undefined
        ? text
        : `${text}\n${result.error.message}`,
      durationMs: Date.now() - started,
    };
  }
}
