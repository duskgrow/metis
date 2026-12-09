import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { formatDuration, formatSummary, runSteps, spawnJustStep } from "./run-steps.mjs";

const scriptPath = fileURLToPath(new URL("./run-steps.mjs", import.meta.url));

test("runSteps succeeds when every step passes and records durations", () => {
  let clock = 0;
  const executed = [];
  const logs = [];

  const outcome = runSteps(["check-fmt", "lint-js", "test-js"], {
    now: () => clock,
    log: (line) => logs.push(line),
    runStep: (step) => {
      executed.push(step);
      clock += 1250;
      return 0;
    },
  });

  assert.deepEqual(executed, ["check-fmt", "lint-js", "test-js"]);
  assert.equal(outcome.allPassed, true);
  assert.equal(outcome.exitCode, 0);
  assert.equal(outcome.totalDurationMs, 3750);
  assert.deepEqual(
    outcome.results.map(({ step, exitCode, passed, durationMs }) => ({
      step,
      exitCode,
      passed,
      durationMs,
    })),
    [
      { step: "check-fmt", exitCode: 0, passed: true, durationMs: 1250 },
      { step: "lint-js", exitCode: 0, passed: true, durationMs: 1250 },
      { step: "test-js", exitCode: 0, passed: true, durationMs: 1250 },
    ],
  );
  const summary = formatSummary(outcome);
  assert.match(summary, /check-fmt\s+PASS\s+0\s+1\.3s/);
  assert.match(summary, /Total: 3\/3 passed, 0 failed \(3\.8s\)/);
  assert.equal(logs.length, 3);
});

test("runSteps does not short-circuit on failures and collects every exit code", () => {
  let clock = 0;
  const executed = [];
  const codes = new Map([
    ["check-fmt", 0],
    ["check-actions", 2],
    ["lint-js", 0],
    ["test-js", 101],
  ]);

  const outcome = runSteps(
    ["check-fmt", "check-actions", "lint-js", "test-js"],
    {
      now: () => clock,
      log: () => {},
      runStep: (step) => {
        executed.push(step);
        clock += 500;
        return codes.get(step);
      },
    },
  );

  assert.deepEqual(executed, [
    "check-fmt",
    "check-actions",
    "lint-js",
    "test-js",
  ]);
  assert.equal(outcome.allPassed, false);
  assert.equal(outcome.exitCode, 1);
  assert.deepEqual(
    outcome.results.map(({ step, exitCode, passed }) => ({
      step,
      exitCode,
      passed,
    })),
    [
      { step: "check-fmt", exitCode: 0, passed: true },
      { step: "check-actions", exitCode: 2, passed: false },
      { step: "lint-js", exitCode: 0, passed: true },
      { step: "test-js", exitCode: 101, passed: false },
    ],
  );
  const summary = formatSummary(outcome);
  assert.match(summary, /check-actions\s+FAIL\s+2\s+0\.5s/);
  assert.match(summary, /test-js\s+FAIL\s+101\s+0\.5s/);
  assert.match(summary, /Total: 2\/4 passed, 2 failed \(2\.0s\)/);
});

test("runSteps captures thrown spawn errors and still runs remaining steps", () => {
  const executed = [];
  const outcome = runSteps(["broken", "after"], {
    now: () => 0,
    log: () => {},
    runStep: (step) => {
      executed.push(step);
      if (step === "broken") throw new Error("spawn ENOENT");
      return 0;
    },
  });

  assert.deepEqual(executed, ["broken", "after"]);
  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.results[0].passed, false);
  assert.equal(outcome.results[0].exitCode, 1);
  assert.equal(outcome.results[1].passed, true);
});

test("runSteps stops immediately on SIGINT and exits with 130", () => {
  const executed = [];
  const logs = [];
  const outcome = runSteps(["first", "second", "third"], {
    now: () => 0,
    log: (line) => logs.push(line),
    runStep: (step) => {
      executed.push(step);
      if (step === "second") return { status: null, signal: "SIGINT" };
      return { status: 0, signal: null };
    },
  });

  assert.deepEqual(executed, ["first", "second"]);
  assert.equal(outcome.allPassed, false);
  assert.equal(outcome.exitCode, 130);
  assert.equal(outcome.interruptedSignal, "SIGINT");
  assert.equal(outcome.results[1].signal, "SIGINT");
  assert.equal(outcome.results[1].exitCode, 130);
  assert.ok(logs.some((line) => line.includes("interrupted by SIGINT")));
  const summary = formatSummary(outcome);
  assert.match(summary, /second\s+FAIL \(SIGINT\)\s+130\s+0\.0s/);
});

test("runSteps stops immediately on SIGTERM and exits with 143", () => {
  const executed = [];
  const outcome = runSteps(["first", "second"], {
    now: () => 0,
    log: () => {},
    runStep: (step) => {
      executed.push(step);
      return { status: null, signal: "SIGTERM" };
    },
  });

  assert.deepEqual(executed, ["first"]);
  assert.equal(outcome.exitCode, 143);
  assert.equal(outcome.interruptedSignal, "SIGTERM");
});

test("runSteps records non-interrupt signals like SIGKILL and continues remaining steps", () => {
  const executed = [];
  const outcome = runSteps(["oom-step", "after"], {
    now: () => 0,
    log: () => {},
    runStep: (step) => {
      executed.push(step);
      if (step === "oom-step") return { status: null, signal: "SIGKILL" };
      return { status: 0, signal: null };
    },
  });

  assert.deepEqual(executed, ["oom-step", "after"]);
  assert.equal(outcome.allPassed, false);
  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.results[0].passed, false);
  assert.equal(outcome.results[0].signal, "SIGKILL");
  assert.equal(outcome.results[1].passed, true);
  const summary = formatSummary(outcome);
  assert.match(summary, /oom-step\s+FAIL \(SIGKILL\)\s+1\s+0\.0s/);
  assert.match(summary, /after\s+PASS\s+0\s+0\.0s/);
});

test("spawnJustStep runs directly without shell and falls back to cmd.exe on Windows ENOENT", () => {
  const calls = [];
  const outcome = spawnJustStep("lint-js", {
    runner: "just",
    platform: "win32",
    spawn: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      if (calls.length === 1) {
        const err = new Error("spawn just ENOENT");
        err.code = "ENOENT";
        return { status: null, signal: null, error: err };
      }
      return { status: 0, signal: null };
    },
  });

  assert.deepEqual(outcome, { status: 0, signal: null });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].cmd, "just");
  assert.deepEqual(calls[0].args, ["lint-js"]);
  assert.equal("shell" in calls[0].opts, false);
  assert.equal(calls[1].cmd, "cmd.exe");
  assert.deepEqual(calls[1].args, ["/d", "/s", "/c", "just", "lint-js"]);
});

test("spawnJustStep does not fall back to cmd.exe on Windows when runner ends with .exe or on Unix", () => {
  const enoent = () => {
    const err = new Error("spawn ENOENT");
    err.code = "ENOENT";
    return { status: null, signal: null, error: err };
  };

  let winExeCalls = 0;
  assert.throws(() => {
    spawnJustStep("lint-js", {
      runner: "just.exe",
      platform: "win32",
      spawn: () => {
        winExeCalls += 1;
        return enoent();
      },
    });
  }, /ENOENT/);
  assert.equal(winExeCalls, 1);

  let linuxCalls = 0;
  assert.throws(() => {
    spawnJustStep("lint-js", {
      runner: "just",
      platform: "linux",
      spawn: () => {
        linuxCalls += 1;
        return enoent();
      },
    });
  }, /ENOENT/);
  assert.equal(linuxCalls, 1);
});

test("formatDuration formats sub-minute and minute durations", () => {
  assert.equal(formatDuration(450), "0.5s");
  assert.equal(formatDuration(65_400), "1m 5.4s");
});

test("CLI rejects empty argument list with exit code 2", () => {
  const result = spawnSync(process.execPath, [scriptPath], {
    encoding: "utf8",
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Usage:/);
});
