import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { safeRemoveTree } from "../../../scripts/safe-rm.mjs";
import {
  extractWorkHomeOption,
  runMetisCli,
  type CliIo,
} from "../dist/cli.js";

interface CapturedCli {
  readonly io: CliIo;
  readonly logs: string[];
  readonly errors: string[];
  readonly reset: () => void;
}

function createCapturedCli(env: NodeJS.ProcessEnv, cwd?: string): CapturedCli {
  const logs: string[] = [];
  const errors: string[] = [];
  return {
    io: {
      log: (line) => logs.push(line),
      error: (line) => errors.push(line),
      env,
      cwd,
    },
    logs,
    errors,
    reset: () => {
      logs.length = 0;
      errors.length = 0;
    },
  };
}

test("metis work CLI help exits 0 cleanly without creating ledger state", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "metis-work-help-"));
  try {
    const metisHome = join(tempDir, "metis-home");
    const cap = createCapturedCli({ METIS_HOME: metisHome }, tempDir);

    const mainHelpCode = await runMetisCli(["--help"], cap.io);
    assert.equal(mainHelpCode, 0);
    assert.equal(cap.errors.length, 0);
    assert.match(cap.logs.join("\n"), /metis work\s+<command>/);

    cap.reset();
    const workHelpFlagCode = await runMetisCli(["work", "--help"], cap.io);
    assert.equal(workHelpFlagCode, 0);
    assert.equal(cap.errors.length, 0);
    assert.match(cap.logs.join("\n"), /metis work <command>/);

    cap.reset();
    const workHelpSubcmdCode = await runMetisCli(["work", "help"], cap.io);
    assert.equal(workHelpSubcmdCode, 0);
    assert.equal(cap.errors.length, 0);
    assert.match(cap.logs.join("\n"), /metis work <command>/);

    assert.equal(
      existsSync(join(metisHome, "work", "ledger.sqlite")),
      false,
      "help commands must not initialize ledger.sqlite on disk",
    );
  } finally {
    safeRemoveTree(tempDir);
  }
});

test("metis work CLI executes full Work OS lifecycle strictly under isolated METIS_HOME", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "metis-work-e2e-"));
  try {
    const metisHome = join(tempDir, "metis-home");
    const cwdDir = join(tempDir, "caller-cwd");
    const folderRel = "notes-folder";
    const folderAbs = join(cwdDir, folderRel);
    mkdirSync(folderAbs, { recursive: true });
    writeFileSync(join(folderAbs, "README.md"), "# Domain Notes\n", "utf8");

    const cap = createCapturedCli({ METIS_HOME: metisHome }, cwdDir);
    const ledgerPath = join(metisHome, "work", "ledger.sqlite");

    const runJson = async <T = unknown>(
      args: readonly string[],
    ): Promise<{ code: number; payload: { ok: boolean; data: T } }> => {
      cap.reset();
      const code = await runMetisCli(["work", ...args, "--json"], cap.io);
      assert.equal(
        cap.errors.length,
        0,
        `unexpected stderr for ${args.join(" ")}: ${cap.errors.join("\n")}`,
      );
      const raw = cap.logs.at(-1) ?? "";
      const payload = JSON.parse(raw) as { ok: boolean; data: T };
      return { code, payload };
    };

    // 1. init creates $METIS_HOME/work/ledger.sqlite and nothing in cwd
    const init = await runJson<{
      initialized: boolean;
      dataDir: string;
      dbPath: string;
      schemaVersion: number;
    }>(["init"]);
    assert.equal(init.code, 0);
    assert.equal(init.payload.ok, true);
    assert.equal(init.payload.data.initialized, true);
    assert.equal(init.payload.data.dataDir, join(metisHome, "work"));
    assert.equal(init.payload.data.dbPath, ledgerPath);
    assert.equal(existsSync(ledgerPath), true);
    assert.deepEqual(readdirSync(cwdDir), [folderRel]);

    // 2. add works WITHOUT workspace mount (Life / Project / Architecture domains)
    const addA = await runJson<{
      outcome: string;
      work: { id: string; title: string; status: string; workspaceMountId: string | null };
    }>([
      "add",
      "Design quarterly learning syllabus",
      "--summary",
      "Structured spaced-repetition plan with review checkpoints",
      "--project",
      "learning",
      "--status",
      "ready",
    ]);
    assert.equal(addA.code, 0);
    assert.equal(addA.payload.data.outcome, "created");
    assert.equal(addA.payload.data.work.workspaceMountId, null);
    const workAId = addA.payload.data.work.id;

    const addB = await runJson<{
      outcome: string;
      work: { id: string; status: string };
    }>([
      "add",
      "Prepare mid-quarter review rubric",
      "--project",
      "learning",
      "--status",
      "ready",
    ]);
    assert.equal(addB.code, 0);
    const workBId = addB.payload.data.work.id;

    // 3. ls --json returns created works
    const listed = await runJson<{ works: Array<{ id: string; title: string }> }>([
      "ls",
    ]);
    assert.equal(listed.code, 0);
    assert.equal(listed.payload.data.works.length, 2);
    assert.ok(listed.payload.data.works.some((w) => w.id === workAId));
    assert.ok(listed.payload.data.works.some((w) => w.id === workBId));

    // 4. edge + ready verifies topological Ready Frontier
    const edge = await runJson<{ edge: { fromId: string; toId: string; kind: string } }>([
      "edge",
      workAId,
      "blocks",
      workBId,
      "--reason",
      "Rubric depends on finalized syllabus",
    ]);
    assert.equal(edge.code, 0);

    const ready = await runJson<{
      frontier: Array<{ work: { id: string }; downstreamBlocksCount: number }>;
    }>(["ready"]);
    assert.equal(ready.code, 0);
    assert.deepEqual(
      ready.payload.data.frontier.map((entry) => entry.work.id),
      [workAId],
    );
    assert.equal(ready.payload.data.frontier[0]?.downstreamBlocksCount, 1);

    // 5. mount folder (relative to io.cwd) without mutating mounted folder
    const mounted = await runJson<{
      work: { id: string; workspaceMountId: string };
      mount: { id: string; driver: string; rootPath: string };
    }>(["mount", workAId, "folder", folderRel]);
    assert.equal(mounted.code, 0);
    assert.equal(mounted.payload.data.mount.driver, "folder");
    assert.equal(mounted.payload.data.mount.rootPath, folderAbs);
    assert.deepEqual(
      readdirSync(folderAbs),
      ["README.md"],
      "mounting a folder must never write hidden metadata inside user workspace",
    );

    // 6. supersede + inherit heritage across works
    const addC = await runJson<{ work: { id: string } }>([
      "add",
      "Adaptive syllabus v2 with practical labs",
      "--project",
      "learning",
      "--status",
      "ready",
    ]);
    assert.equal(addC.code, 0);
    const workCId = addC.payload.data.work.id;

    const superseded = await runJson<{
      oldWork: { id: string; status: string };
      newWork: { id: string };
      staleWorkIds: string[];
    }>([
      "supersede",
      workAId,
      workCId,
      "--reason",
      "Replaced static syllabus with lab-first revision",
    ]);
    assert.equal(superseded.code, 0);
    assert.equal(superseded.payload.data.oldWork.status, "superseded");
    assert.ok(superseded.payload.data.staleWorkIds.includes(workBId));

    const inherited = await runJson<{
      fromWorkId: string;
      toWorkId: string;
      inheritedArtifacts: unknown[];
    }>(["inherit", workAId, workCId]);
    assert.equal(inherited.code, 0);
    assert.equal(inherited.payload.data.fromWorkId, workAId);
    assert.equal(inherited.payload.data.toWorkId, workCId);

    // 7. compost with child work cascades cleanly
    const addChild = await runJson<{ work: { id: string } }>([
      "add",
      "Draft optional appendix exercises",
      "--parent",
      workCId,
      "--status",
      "ready",
    ]);
    assert.equal(addChild.code, 0);
    const childId = addChild.payload.data.work.id;

    const composted = await runJson<{
      work: { id: string; status: string };
      compostedChildIds: string[];
    }>(["compost", workCId, "--reason", "Archived after quarter pivot"]);
    assert.equal(composted.code, 0);
    assert.equal(composted.payload.data.work.status, "composted");
    assert.deepEqual(composted.payload.data.compostedChildIds, [childId]);

    // 8. digest renders L2 summary & backpressure
    const digest = await runJson<{
      generatedAt: string;
      backpressure: { pendingReviews: number; maxPendingReviews: number };
      staleWorkIds: string[];
    }>(["digest"]);
    assert.equal(digest.code, 0);
    assert.ok(digest.payload.data.generatedAt.length > 0);
    assert.equal(typeof digest.payload.data.backpressure.pendingReviews, "number");
    assert.ok(digest.payload.data.staleWorkIds.includes(workBId));

    // Verify ledger lives strictly inside METIS_HOME/work and nowhere else in cwd
    assert.equal(existsSync(ledgerPath), true);
    assert.deepEqual(readdirSync(cwdDir), [folderRel]);
  } finally {
    safeRemoveTree(tempDir);
  }
});

test("metis work honors --home override, propagates errors, and runs via dist/bin.js", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "metis-work-home-bin-"));
  try {
    const envHome = join(tempDir, "env-home");
    const flagHome1 = join(tempDir, "flag-home-1");
    const flagHome2 = join(tempDir, "flag-home-2");
    const cap = createCapturedCli({ METIS_HOME: envHome }, tempDir);

    // --home <dir> before subcommand overrides env.METIS_HOME
    const code1 = await runMetisCli(
      ["work", "--home", flagHome1, "init", "--json"],
      cap.io,
    );
    assert.equal(code1, 0);
    assert.equal(existsSync(join(flagHome1, "work", "ledger.sqlite")), true);
    assert.equal(existsSync(join(envHome, "work", "ledger.sqlite")), false);

    // --home=<dir> after subcommand also overrides env.METIS_HOME
    cap.reset();
    const code2 = await runMetisCli(
      ["work", "init", `--home=${flagHome2}`, "--json"],
      cap.io,
    );
    assert.equal(code2, 0);
    assert.equal(existsSync(join(flagHome2, "work", "ledger.sqlite")), true);
    assert.equal(existsSync(join(envHome, "work", "ledger.sqlite")), false);

    // Missing --home value fails with exitCode 1
    cap.reset();
    const missingHomeCode = await runMetisCli(["work", "init", "--home"], cap.io);
    assert.equal(missingHomeCode, 1);
    assert.match(cap.errors.join("\n"), /Missing directory path for --home/);

    // Unknown work subcommand propagates exitCode 1 and stderr
    cap.reset();
    const badCmdCode = await runMetisCli(["work", "no-such-cmd"], cap.io);
    assert.equal(badCmdCode, 1);
    assert.match(cap.errors.join("\n"), /ERR_INVALID_INPUT/);

    // End-to-end compiled bin invocation with isolated METIS_HOME
    const binPath = resolve(import.meta.dirname, "../dist/bin.js");
    const binHelp = spawnSync(process.execPath, [binPath, "work", "--help"], {
      env: { ...process.env, METIS_HOME: envHome },
      encoding: "utf8",
    });
    assert.equal(binHelp.status, 0, binHelp.stderr);
    assert.match(binHelp.stdout, /metis work <command>/);

    const binInit = spawnSync(
      process.execPath,
      [binPath, "work", "init", "--json"],
      {
        env: { ...process.env, METIS_HOME: envHome },
        encoding: "utf8",
      },
    );
    assert.equal(binInit.status, 0, binInit.stderr);
    const parsedBinInit = JSON.parse(binInit.stdout) as {
      ok: boolean;
      data: { dbPath: string };
    };
    assert.equal(parsedBinInit.ok, true);
    assert.equal(parsedBinInit.data.dbPath, join(envHome, "work", "ledger.sqlite"));
    assert.equal(existsSync(join(envHome, "work", "ledger.sqlite")), true);

    const binErr = spawnSync(
      process.execPath,
      [binPath, "work", "nonexistent-subcommand"],
      {
        env: { ...process.env, METIS_HOME: envHome },
        encoding: "utf8",
      },
    );
    assert.equal(binErr.status, 1);
    assert.match(binErr.stderr, /ERR_INVALID_INPUT/);
  } finally {
    safeRemoveTree(tempDir);
  }
});

test("extractWorkHomeOption rejects missing/flag-like values and respects -- and value-taking flags", () => {
  // Valid forms
  assert.deepEqual(extractWorkHomeOption(["--home", "/tmp/h1", "init"]), {
    home: "/tmp/h1",
    forwardArgs: ["init"],
  });
  assert.deepEqual(extractWorkHomeOption(["init", "--home=/tmp/h2", "--json"]), {
    home: "/tmp/h2",
    forwardArgs: ["init", "--json"],
  });

  // Missing or flag-like values rejected
  for (const badArgs of [
    ["init", "--home"],
    ["init", "--home", "   "],
    ["init", "--home", "--json"],
    ["init", "--home", "-h"],
    ["init", "--home", "--"],
    ["init", "--home="],
    ["init", "--home=   "],
    ["init", "--home=--json"],
    ["init", "--home=-dir"],
  ]) {
    const res = extractWorkHomeOption(badArgs);
    assert.match(
      res.error ?? "",
      /Missing directory path for --home/,
      `expected error for args: ${JSON.stringify(badArgs)}`,
    );
  }

  // Stops at -- and keeps -- plus everything after intact
  assert.deepEqual(extractWorkHomeOption(["add", "--", "Fix --home flag"]), {
    home: undefined,
    forwardArgs: ["add", "--", "Fix --home flag"],
  });
  assert.deepEqual(
    extractWorkHomeOption(["add", "--", "--home", "./must-not-use"]),
    {
      home: undefined,
      forwardArgs: ["add", "--", "--home", "./must-not-use"],
    },
  );
  assert.deepEqual(
    extractWorkHomeOption(["add", "--", "--home=./must-not-use"]),
    {
      home: undefined,
      forwardArgs: ["add", "--", "--home=./must-not-use"],
    },
  );
  assert.deepEqual(
    extractWorkHomeOption(["--home", "/tmp/ok", "add", "--", "--home", "--json"]),
    {
      home: "/tmp/ok",
      forwardArgs: ["add", "--", "--home", "--json"],
    },
  );

  // Does not steal --home / --home=... when immediately following a value-taking flag
  assert.deepEqual(
    extractWorkHomeOption(["add", "Title", "--summary", "--home"]),
    {
      home: undefined,
      forwardArgs: ["add", "Title", "--summary", "--home"],
    },
  );
  assert.deepEqual(
    extractWorkHomeOption(["add", "Title", "--summary", "--home", "--json"]),
    {
      home: undefined,
      forwardArgs: ["add", "Title", "--summary", "--home", "--json"],
    },
  );
  assert.deepEqual(
    extractWorkHomeOption(["add", "Title", "--summary", "--home=/tmp/nope"]),
    {
      home: undefined,
      forwardArgs: ["add", "Title", "--summary", "--home=/tmp/nope"],
    },
  );
  assert.deepEqual(
    extractWorkHomeOption([
      "add",
      "Title",
      "--summary",
      "--home",
      "--home",
      "/tmp/real",
    ]),
    {
      home: "/tmp/real",
      forwardArgs: ["add", "Title", "--summary", "--home"],
    },
  );
  // Phase 4B-1 value flags (--note, --window-days, --min) also protect following tokens
  assert.deepEqual(
    extractWorkHomeOption(["checkin", "wrk_1", "--note", "--home", "--home", "/tmp/h3"]),
    {
      home: "/tmp/h3",
      forwardArgs: ["checkin", "wrk_1", "--note", "--home"],
    },
  );
  assert.deepEqual(
    extractWorkHomeOption([
      "evolve",
      "--propose",
      "--window-days",
      "14",
      "--min",
      "2",
      "--home",
      "/tmp/h4",
    ]),
    {
      home: "/tmp/h4",
      forwardArgs: ["evolve", "--propose", "--window-days", "14", "--min", "2"],
    },
  );
});

test("metis work CLI rejects malformed --home without creating cwd files and preserves -- and flag values", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "metis-work-home-hardening-"));
  try {
    const envHome = join(tempDir, "env-home");
    const cwdDir = join(tempDir, "empty-cwd");
    const explicitHome1 = join(tempDir, "explicit-home-1");
    const explicitHome2 = join(tempDir, "explicit-home-2");
    mkdirSync(cwdDir, { recursive: true });
    const cap = createCapturedCli({ METIS_HOME: envHome }, cwdDir);

    // 1. `metis work init --home --json` fails with exit code 1 and creates ZERO files in cwd or envHome
    const dashNextCode = await runMetisCli(
      ["work", "init", "--home", "--json"],
      cap.io,
    );
    assert.equal(dashNextCode, 1);
    assert.match(cap.errors.join("\n"), /Missing directory path for --home/);
    assert.deepEqual(readdirSync(cwdDir), []);
    assert.equal(existsSync(join(cwdDir, "--json")), false);
    assert.equal(existsSync(join(envHome, "work", "ledger.sqlite")), false);

    // 2. `metis work init --home=` and `--home=--json` fail with exit code 1 and create ZERO files
    for (const badArg of ["--home=", "--home=--json", "--home=-foo"]) {
      cap.reset();
      const code = await runMetisCli(["work", "init", badArg], cap.io);
      assert.equal(code, 1, `expected exitCode 1 for ${badArg}`);
      assert.match(cap.errors.join("\n"), /Missing directory path for --home/);
      assert.deepEqual(readdirSync(cwdDir), []);
      assert.equal(existsSync(join(envHome, "work", "ledger.sqlite")), false);
    }

    // 3. Valid `metis work --home <dir> init` and `metis work init --home=<dir>` work cleanly
    cap.reset();
    const validSpaceCode = await runMetisCli(
      ["work", "--home", explicitHome1, "init"],
      cap.io,
    );
    assert.equal(validSpaceCode, 0);
    assert.equal(cap.errors.length, 0);
    assert.equal(existsSync(join(explicitHome1, "work", "ledger.sqlite")), true);
    assert.deepEqual(readdirSync(cwdDir), []);

    cap.reset();
    const validEqCode = await runMetisCli(
      ["work", "init", `--home=${explicitHome2}`],
      cap.io,
    );
    assert.equal(validEqCode, 0);
    assert.equal(cap.errors.length, 0);
    assert.equal(existsSync(join(explicitHome2, "work", "ledger.sqlite")), true);
    assert.deepEqual(readdirSync(cwdDir), []);

    // 4. `metis work add -- "Fix --home flag"` keeps `--home` in the title and does NOT treat it as an option
    cap.reset();
    const afterDashDashCode = await runMetisCli(
      ["work", "add", "--", "Fix --home flag"],
      cap.io,
    );
    assert.equal(afterDashDashCode, 0, cap.errors.join("\n"));
    assert.equal(cap.errors.length, 0);
    assert.deepEqual(readdirSync(cwdDir), []);
    assert.equal(existsSync(join(envHome, "work", "ledger.sqlite")), true);

    cap.reset();
    const lsCode = await runMetisCli(["work", "ls", "--json"], cap.io);
    assert.equal(lsCode, 0);
    const lsPayload = JSON.parse(cap.logs.at(-1) ?? "{}") as {
      ok: boolean;
      data: { works: Array<{ title: string; summary: string | null }> };
    };
    assert.equal(lsPayload.ok, true);
    assert.ok(
      lsPayload.data.works.some((w) => w.title === "Fix --home flag"),
      `expected title "Fix --home flag", got: ${JSON.stringify(lsPayload.data.works)}`,
    );

    // `--` also prevents `--home ./must-not-create` from creating anything in cwd
    cap.reset();
    await runMetisCli(["work", "add", "--", "--home", "./must-not-create"], cap.io);
    assert.equal(existsSync(join(cwdDir, "must-not-create")), false);
    assert.deepEqual(readdirSync(cwdDir), []);

    // 5. `metis work add "Title" --summary --home` does NOT steal `--home` from `--summary`
    cap.reset();
    const summaryHomeCode = await runMetisCli(
      ["work", "add", "Title", "--summary", "--home", "--json"],
      cap.io,
    );
    assert.deepEqual(readdirSync(cwdDir), []);
    assert.equal(existsSync(join(cwdDir, "--json")), false);
    assert.doesNotMatch(
      cap.errors.join("\n"),
      /Missing directory path for --home/,
    );
    if (summaryHomeCode === 0) {
      const addPayload = JSON.parse(cap.logs.at(-1) ?? "{}") as {
        ok: boolean;
        data: { work: { title: string; summary: string | null } };
      };
      assert.equal(addPayload.ok, true);
      assert.equal(addPayload.data.work.title, "Title");
      assert.equal(addPayload.data.work.summary, "--home");
    } else {
      assert.equal(summaryHomeCode, 1);
      const errOut = `${cap.logs.join("\n")}\n${cap.errors.join("\n")}`;
      assert.match(errOut, /ERR_INVALID_INPUT/);
    }

    // Quoted summary containing `--home` works end-to-end too
    cap.reset();
    const quotedSummaryCode = await runMetisCli(
      ["work", "add", "Quoted flag value", "--summary", "Handle --home safely", "--json"],
      cap.io,
    );
    assert.equal(quotedSummaryCode, 0, cap.errors.join("\n"));
    const quotedPayload = JSON.parse(cap.logs.at(-1) ?? "{}") as {
      ok: boolean;
      data: { work: { title: string; summary: string | null } };
    };
    assert.equal(quotedPayload.ok, true);
    assert.equal(quotedPayload.data.work.summary, "Handle --home safely");
    assert.deepEqual(readdirSync(cwdDir), []);
  } finally {
    safeRemoveTree(tempDir);
  }
});

test("apps/server dist/bin.js work mcp serves 4-verb stdio MCP under 2.5 KiB and exits cleanly on EOF", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "metis-work-bin-mcp-"));
  try {
    const metisHome = join(tempDir, "metis-home");
    const binPath = resolve(import.meta.dirname, "../dist/bin.js");

    // Seed a work item via compiled CLI first
    const addRes = spawnSync(
      process.execPath,
      [binPath, "work", "add", "MCP bin smoke task", "--status", "ready", "--json"],
      {
        env: { ...process.env, METIS_HOME: metisHome },
        encoding: "utf8",
      },
    );
    assert.equal(addRes.status, 0, addRes.stderr);
    const created = JSON.parse(addRes.stdout) as {
      ok: boolean;
      data: { work: { id: string } };
    };
    assert.equal(created.ok, true);
    const workId = created.data.work.id;

    // Spawn `metis work mcp` over real stdio pipes
    const child = spawn(process.execPath, [binPath, "work", "mcp"], {
      env: { ...process.env, METIS_HOME: metisHome },
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdoutBuf = "";
    let stderrBuf = "";
    const responses: Array<Record<string, unknown>> = [];
    let wake: (() => void) | null = null;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdoutBuf += chunk;
      let nl = stdoutBuf.indexOf("\n");
      while (nl !== -1) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (line.length > 0) {
          responses.push(JSON.parse(line) as Record<string, unknown>);
          wake?.();
        }
        nl = stdoutBuf.indexOf("\n");
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderrBuf += chunk;
    });

    const sendAndWait = async (
      req: Record<string, unknown>,
      expectedCount: number,
    ): Promise<void> => {
      child.stdin.write(`${JSON.stringify(req)}\n`);
      const deadline = Date.now() + 5_000;
      while (responses.length < expectedCount) {
        if (Date.now() > deadline) {
          throw new Error(
            `Timed out waiting for MCP response #${expectedCount} (stderr=${stderrBuf})`,
          );
        }
        await new Promise<void>((r) => {
          const t = setTimeout(r, 20);
          wake = () => {
            clearTimeout(t);
            wake = null;
            r();
          };
        });
      }
    };

    await sendAndWait({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, 1);
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    await sendAndWait({ jsonrpc: "2.0", id: 2, method: "tools/list" }, 2);
    await sendAndWait(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "work_query", arguments: { op: "list" } },
      },
      3,
    );

    child.stdin.end();
    const exitCode = await new Promise<number | null>((resolveExit, rejectExit) => {
      child.once("error", rejectExit);
      child.once("close", (code) => resolveExit(code));
    });

    assert.equal(exitCode, 0, `unexpected stderr: ${stderrBuf}`);
    assert.equal(stderrBuf, "");
    assert.equal(responses.length, 3);

    const toolsResult = responses[1]?.result as {
      tools: Array<{ name: string }>;
    };
    const toolsBytes = Buffer.byteLength(JSON.stringify(toolsResult), "utf8");
    assert.equal(toolsResult.tools.length, 4);
    assert.ok(toolsBytes <= 2560, `expected tools/list <= 2560 B, got ${toolsBytes}`);

    const queryResult = responses[2]?.result as {
      isError: boolean;
      content: Array<{ text: string }>;
    };
    assert.equal(queryResult.isError, false);
    const parsedList = JSON.parse(queryResult.content[0]!.text) as {
      works: Array<{ id: string }>;
    };
    assert.ok(parsedList.works.some((w) => w.id === workId));
  } finally {
    safeRemoveTree(tempDir);
  }
});

test("metis work CLI supports lens, checkin, and evolve --propose end-to-end", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "metis-work-phase4b-cli-"));
  try {
    const metisHome = join(tempDir, "metis-home");
    const cap = createCapturedCli({ METIS_HOME: metisHome }, tempDir);

    const runJson = async <T = unknown>(
      args: readonly string[],
    ): Promise<{ code: number; payload: { ok: boolean; data: T } }> => {
      cap.reset();
      const code = await runMetisCli(["work", ...args, "--json"], cap.io);
      assert.equal(
        cap.errors.length,
        0,
        `unexpected stderr for ${args.join(" ")}: ${cap.errors.join("\n")}`,
      );
      const raw = cap.logs.at(-1) ?? "";
      return { code, payload: JSON.parse(raw) as { ok: boolean; data: T } };
    };

    // 1. Learning lens
    const studyAdd = await runJson<{ work: { id: string } }>([
      "add",
      "Spaced repetition calculus card",
      "--cadence",
      "decaying",
      "--status",
      "ready",
      "--project",
      "math",
    ]);
    assert.equal(studyAdd.code, 0);
    const studyId = studyAdd.payload.data.work.id;

    const learningLens = await runJson<{
      lens: string;
      dueNow: Array<{ work: { id: string } }>;
      stats: { total: number; dueNowCount: number };
    }>(["lens", "learning"]);
    assert.equal(learningLens.code, 0);
    assert.equal(learningLens.payload.ok, true);
    assert.equal(learningLens.payload.data.lens, "learning");
    assert.equal(learningLens.payload.data.stats.total, 1);
    assert.equal(learningLens.payload.data.stats.dueNowCount, 1);
    assert.equal(learningLens.payload.data.dueNow[0]?.work.id, studyId);

    // 2. Life check-in (completed + forgiving --skip with --note) & life lens
    const habitAdd = await runJson<{ work: { id: string } }>([
      "add",
      "Morning stretch routine",
      "--cadence",
      "recurring",
      "--status",
      "ready",
      "--project",
      "health",
    ]);
    assert.equal(habitAdd.code, 0);
    const habitId = habitAdd.payload.data.work.id;

    const checkInDone = await runJson<{
      outcome: string;
      currentStreak: number;
      bestStreak: number;
    }>(["checkin", habitId, "--note", "15m mobility flow"]);
    assert.equal(checkInDone.code, 0);
    assert.equal(checkInDone.payload.data.outcome, "completed");
    assert.equal(checkInDone.payload.data.currentStreak, 1);
    assert.equal(checkInDone.payload.data.bestStreak, 1);

    const checkInSkip = await runJson<{
      outcome: string;
      currentStreak: number;
      bestStreak: number;
    }>(["checkin", habitId, "--skip", "--note", "Travel morning"]);
    assert.equal(checkInSkip.code, 0);
    assert.equal(checkInSkip.payload.data.outcome, "skipped");
    assert.equal(checkInSkip.payload.data.currentStreak, 0);
    assert.equal(checkInSkip.payload.data.bestStreak, 1);

    const lifeLens = await runJson<{
      lens: string;
      stats: { totalRhythms: number };
      rhythms: Array<{ work: { id: string }; skipCount: number; bestStreak: number }>;
    }>(["lens", "life"]);
    assert.equal(lifeLens.code, 0);
    assert.equal(lifeLens.payload.data.lens, "life");
    assert.equal(lifeLens.payload.data.stats.totalRhythms, 1);
    assert.equal(lifeLens.payload.data.rhythms[0]?.skipCount, 1);
    assert.equal(lifeLens.payload.data.rhythms[0]?.bestStreak, 1);

    // 3. Double-loop evolve --propose --window-days 30 --min 2 (plus idempotent second run)
    const v1 = await runJson<{ work: { id: string } }>([
      "add",
      "Deploy script v1",
      "--project",
      "ops",
      "--status",
      "ready",
      "--no-dedup",
    ]);
    const v2 = await runJson<{ work: { id: string } }>([
      "add",
      "Deploy script v2",
      "--project",
      "ops",
      "--status",
      "ready",
      "--no-dedup",
    ]);
    const v3 = await runJson<{ work: { id: string } }>([
      "add",
      "Deploy script v3",
      "--project",
      "ops",
      "--status",
      "ready",
      "--no-dedup",
    ]);
    assert.equal(
      (await runJson(["supersede", v1.payload.data.work.id, v2.payload.data.work.id])).code,
      0,
    );
    assert.equal(
      (await runJson(["supersede", v2.payload.data.work.id, v3.payload.data.work.id])).code,
      0,
    );

    const evolveFirst = await runJson<{
      windowDays: number;
      minOccurrences: number;
      clusters: Array<{ patternKey: string; count: number }>;
      createdWorks: Array<{ id: string; status: string; traits: Record<string, unknown> }>;
      skippedPatterns: string[];
    }>(["evolve", "--propose", "--window-days", "30", "--min", "2"]);
    assert.equal(evolveFirst.code, 0);
    assert.equal(evolveFirst.payload.ok, true);
    assert.equal(evolveFirst.payload.data.windowDays, 30);
    assert.equal(evolveFirst.payload.data.minOccurrences, 2);
    assert.ok(
      evolveFirst.payload.data.clusters.some((c) => c.patternKey === "supersede_churn:ops"),
    );
    assert.equal(evolveFirst.payload.data.createdWorks.length, 1);
    assert.equal(evolveFirst.payload.data.createdWorks[0]?.status, "shaping");
    assert.equal(evolveFirst.payload.data.createdWorks[0]?.traits.metaWork, true);
    assert.deepEqual(evolveFirst.payload.data.skippedPatterns, []);

    const evolveSecond = await runJson<{
      createdWorks: unknown[];
      skippedPatterns: string[];
    }>(["evolve", "--propose", "--window-days", "30", "--min", "2"]);
    assert.equal(evolveSecond.code, 0);
    assert.equal(evolveSecond.payload.data.createdWorks.length, 0);
    assert.deepEqual(evolveSecond.payload.data.skippedPatterns, ["supersede_churn:ops"]);
  } finally {
    safeRemoveTree(tempDir);
  }
});
