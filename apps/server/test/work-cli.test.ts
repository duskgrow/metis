import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  AuthorizedDeviceStore,
  METIS_WORK_ROUTES,
} from "@metis/protocol";
import {
  MetisWorkService,
  createAuthExchangeHandler,
  createWorkFetchHandler,
} from "@metis/agent-server";
import { safeRemoveTree } from "../../../scripts/safe-rm.mjs";
import {
  extractWorkHomeOption,
  runMetisCli,
  type CliIo,
} from "../dist/cli.js";
import {
  cliDeviceCredentialPath,
  ensureCliDeviceCredential,
} from "../dist/launcher.js";
import { writeServerPresence } from "../dist/presence.js";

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

test("Phase 1 P1-C: ensureCliDeviceCredential creates 0o600 cli-device.json without desktop-config.json, metis work forwards mutations over signed HTTP when online, fails closed on online auth errors, and falls back to SQLite only when offline", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "metis-work-cli-online-auth-"));
  const metisHome = join(tempDir, "metis-home");
  const devicesFile = join(metisHome, "authorized_devices.json");
  const workService = new MetisWorkService({ metisHome });
  const workFetchHandler = createWorkFetchHandler(workService);

  // 1. Provision local CLI credential with ZERO desktop-config.json dependency
  assert.equal(existsSync(join(metisHome, "desktop-config.json")), false);
  const cred1 = ensureCliDeviceCredential(metisHome, devicesFile);
  const cred2 = ensureCliDeviceCredential(metisHome, devicesFile);
  assert.equal(cred1.deviceId, cred2.deviceId);
  assert.equal(cred1.publicKeyPem, cred2.publicKeyPem);
  assert.equal(existsSync(cliDeviceCredentialPath(metisHome)), true);
  assert.equal(existsSync(join(metisHome, "desktop-config.json")), false);
  if (process.platform !== "win32") {
    assert.equal(statSync(cliDeviceCredentialPath(metisHome)).mode & 0o777, 0o600);
  }
  const store = new AuthorizedDeviceStore(devicesFile);
  assert.ok(store.findActive(cred1.deviceId), "cli-device.json must be registered in AuthorizedDeviceStore");

  // 2. Spin up a real loopback HTTP host with /metis/health, /metis/auth/exchange, and /api/metis/work/*
  const issuedCookie = "metis_local_cli_session=valid-owner-token";
  const authExchange = createAuthExchangeHandler({
    store,
    connection: {
      authenticatedUrl: (base: string) => `${base}?token=test-launch-token`,
      authorizeIndex: (_req, res) => {
        res.writeHead(403);
        res.end("forbidden");
      },
      authorizeConnect: (_req, res) => {
        res.writeHead(302, {
          "set-cookie": `${issuedCookie}; Path=/; HttpOnly`,
          location: "./api/remote.mux",
        });
        res.end();
      },
    } as never,
  });

  const httpRequests: string[] = [];
  const server = createServer(async (req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    httpRequests.push(`${req.method} ${reqUrl.pathname}`);

    if (reqUrl.pathname === "/metis/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (reqUrl.pathname === "/metis/auth/exchange") {
      await authExchange(req, res);
      return;
    }
    if (reqUrl.pathname.startsWith("/api/metis/work/")) {
      if (req.headers.cookie !== issuedCookie) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "unauthorized" }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const fetchRes = await workFetchHandler(
        new Request(`http://127.0.0.1${reqUrl.pathname}${reqUrl.search}`, {
          method: req.method ?? "GET",
          headers: { "content-type": "application/json" },
          ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
        }),
      );
      const headers: Record<string, string> = {};
      fetchRes.headers.forEach((v, k) => {
        headers[k] = v;
      });
      res.writeHead(fetchRes.status, headers);
      res.end(await fetchRes.text());
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const boundPort = addr.port;

  try {
    writeServerPresence(metisHome, {
      nodeId: "cli-test-host",
      pid: process.pid,
      host: "127.0.0.1",
      port: boundPort,
      kind: "persistent",
      ownerDeviceId: null,
      hubUrl: null,
      version: "0.0.0-test",
      startedAt: new Date().toISOString(),
    });

    // 3. Online host: `metis work add --json` authenticates via /metis/auth/exchange and writes via HTTP -> broadcasts on WorkHostEventBus!
    const cap = createCapturedCli({ METIS_HOME: metisHome }, tempDir);
    const addCode = await runMetisCli(
      ["work", "add", "Online signed CLI task", "--project", "metis", "--status", "ready", "--json"],
      cap.io,
    );
    assert.equal(addCode, 0, `unexpected CLI errors: ${cap.errors.join("\n")}`);
    assert.ok(httpRequests.includes("GET /metis/health"));
    assert.ok(httpRequests.includes("POST /metis/auth/exchange"));
    assert.ok(httpRequests.includes(`POST ${METIS_WORK_ROUTES.items}`));
    const parsedAdd = JSON.parse(cap.logs.at(-1) ?? "{}") as {
      ok: boolean;
      data: { work: { id: string; title: string } };
    };
    assert.equal(parsedAdd.ok, true);
    assert.equal(parsedAdd.data.work.title, "Online signed CLI task");

    // Verify WorkHostEventBus broadcasted the real-time event!
    const streamRes = await workService.waitStream({ afterSeq: 0, waitMs: 0 });
    assert.ok(
      streamRes.events.some(
        (ev) => ev.kind === "work_upserted" && ev.workId === parsedAdd.data.work.id,
      ),
      "online CLI mutation must broadcast work_upserted on host WorkHostEventBus",
    );

    // 3b. P0-3: Round-trip edge (add & --remove), mount, unmount, checkin (default & --skip),
    //     compost, supersede, and evolve --propose over live signed HTTP with zero SQLite bypass!
    const runOnlineJson = async <T = unknown>(
      args: readonly string[],
      expectedRoute: string,
    ): Promise<T> => {
      cap.reset();
      const beforeCount = httpRequests.length;
      const code = await runMetisCli(["work", ...args, "--json"], cap.io);
      assert.equal(
        code,
        0,
        `expected exit 0 for online \`metis work ${args.join(" ")}\`, errors: ${cap.errors.join("\n")}`,
      );
      const newRequests = httpRequests.slice(beforeCount);
      assert.ok(
        newRequests.includes(`POST ${expectedRoute}`),
        `expected signed HTTP POST ${expectedRoute} for \`metis work ${args.join(" ")}\`, got: ${JSON.stringify(newRequests)}`,
      );
      const parsed = JSON.parse(cap.logs.at(-1) ?? "{}") as { ok: boolean; data: T };
      assert.equal(parsed.ok, true);
      return parsed.data;
    };

    const mountTargetDir = join(tempDir, "online-mount-folder");
    mkdirSync(mountTargetDir, { recursive: true });
    writeFileSync(join(mountTargetDir, "README.md"), "# Online Mount\n", "utf8");

    const workAId = parsedAdd.data.work.id;
    const workB = await runOnlineJson<{ work: { id: string } }>(
      ["add", "Online target task", "--project", "metis", "--status", "ready", "--no-dedup"],
      METIS_WORK_ROUTES.items,
    );
    const workBId = workB.work.id;

    // edge add & edge --remove
    const edgeAdded = await runOnlineJson<{ edge: { fromId: string; toId: string; kind: string } }>(
      ["edge", workAId, "blocks", workBId, "--reason", "Depends on A"],
      METIS_WORK_ROUTES.edges,
    );
    assert.equal(edgeAdded.edge.fromId, workAId);
    assert.equal(edgeAdded.edge.toId, workBId);
    assert.equal(edgeAdded.edge.kind, "blocks");

    const edgeRemoved = await runOnlineJson<{ removed?: boolean }>(
      ["edge", workAId, "blocks", workBId, "--remove"],
      METIS_WORK_ROUTES.edges,
    );
    assert.equal(edgeRemoved.removed, true);

    // mount & unmount
    const mountedOnline = await runOnlineJson<{
      mount: { driver: string; rootPath: string };
      work: { workspaceMountId: string | null };
    }>(["mount", workAId, "folder", "online-mount-folder"], METIS_WORK_ROUTES.mount);
    assert.equal(mountedOnline.mount.driver, "folder");
    assert.equal(mountedOnline.mount.rootPath, mountTargetDir);
    assert.ok(mountedOnline.work.workspaceMountId);

    const unmountedOnline = await runOnlineJson<{
      work: { workspaceMountId: string | null };
    }>(["unmount", workAId], METIS_WORK_ROUTES.mount);
    assert.equal(unmountedOnline.work.workspaceMountId, null);

    // checkin default ('completed') & --skip ('skipped') with --note (NO positional outcome!)
    const habitOnline = await runOnlineJson<{ work: { id: string } }>(
      [
        "add",
        "Online daily stretch",
        "--cadence",
        "recurring",
        "--status",
        "ready",
        "--project",
        "health",
        "--no-dedup",
      ],
      METIS_WORK_ROUTES.items,
    );
    const habitId = habitOnline.work.id;

    const checkinCompleted = await runOnlineJson<{
      outcome: string;
      currentStreak: number;
      bestStreak: number;
    }>(["checkin", habitId, "--note", "Completed online"], METIS_WORK_ROUTES.checkin);
    assert.equal(checkinCompleted.outcome, "completed");
    assert.equal(checkinCompleted.currentStreak, 1);
    assert.equal(checkinCompleted.bestStreak, 1);

    const checkinSkipped = await runOnlineJson<{
      outcome: string;
      currentStreak: number;
      bestStreak: number;
    }>(["checkin", habitId, "--skip", "--note", "Skipped online"], METIS_WORK_ROUTES.checkin);
    assert.equal(checkinSkipped.outcome, "skipped");
    assert.equal(checkinSkipped.currentStreak, 0);
    assert.equal(checkinSkipped.bestStreak, 1);

    // compost over signed HTTP
    const compostTarget = await runOnlineJson<{ work: { id: string } }>(
      ["add", "Online compost target", "--project", "metis", "--status", "ready", "--no-dedup"],
      METIS_WORK_ROUTES.items,
    );
    const compostedOnline = await runOnlineJson<{ work: { id: string; status: string } }>(
      ["compost", compostTarget.work.id, "--reason", "Archived online"],
      METIS_WORK_ROUTES.action,
    );
    assert.equal(compostedOnline.work.status, "composted");

    // supersede x2 + evolve --propose over signed HTTP
    const ev1 = await runOnlineJson<{ work: { id: string } }>(
      ["add", "Online deploy v1", "--project", "ops", "--status", "ready", "--no-dedup"],
      METIS_WORK_ROUTES.items,
    );
    const ev2 = await runOnlineJson<{ work: { id: string } }>(
      ["add", "Online deploy v2", "--project", "ops", "--status", "ready", "--no-dedup"],
      METIS_WORK_ROUTES.items,
    );
    const ev3 = await runOnlineJson<{ work: { id: string } }>(
      ["add", "Online deploy v3", "--project", "ops", "--status", "ready", "--no-dedup"],
      METIS_WORK_ROUTES.items,
    );
    const sup1 = await runOnlineJson<{ work: { id: string; status: string } }>(
      ["supersede", ev1.work.id, ev2.work.id, "--reason", "v2 online"],
      METIS_WORK_ROUTES.action,
    );
    assert.equal(sup1.work.status, "superseded");
    const sup2 = await runOnlineJson<{ work: { id: string; status: string } }>(
      ["supersede", ev2.work.id, ev3.work.id, "--reason", "v3 online"],
      METIS_WORK_ROUTES.action,
    );
    assert.equal(sup2.work.status, "superseded");

    const evolvedOnline = await runOnlineJson<{
      clusters: Array<{ patternKey: string }>;
      createdWorks: Array<{ id: string; status: string }>;
    }>(["evolve", "--propose", "--window-days", "30", "--min", "2"], METIS_WORK_ROUTES.evolve);
    assert.ok(evolvedOnline.clusters.some((c) => c.patternKey === "supersede_churn:ops"));
    assert.equal(evolvedOnline.createdWorks.length, 1);

    // 4. Online host with revoked/missing cli-device.json: MUST fail closed (exit 1) and NEVER silently write to SQLite!
    unlinkSync(cliDeviceCredentialPath(metisHome));
    cap.reset();
    const failedAuthCode = await runMetisCli(
      ["work", "add", "Should not bypass to SQLite", "--json"],
      cap.io,
    );
    assert.equal(failedAuthCode, 1);
    assert.match(cap.errors.join("\n"), /cli-device\.json|credential/i);
    assert.equal(
      workService
        .getKernel()
        .listWorks({ limit: 50 })
        .some((w) => w.title === "Should not bypass to SQLite"),
      false,
      "online auth failure must NEVER silently fall back to direct SQLite",
    );

    // 5. Offline host (dead PID / closed server): cleanly falls back to direct SQLite
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    cap.reset();
    const offlineCode = await runMetisCli(
      ["work", "add", "Offline fallback task", "--status", "ready", "--json"],
      {
        ...cap.io,
        isPidAlive: () => false,
      },
    );
    assert.equal(offlineCode, 0, `unexpected offline fallback error: ${cap.errors.join("\n")}`);
    const parsedOffline = JSON.parse(cap.logs.at(-1) ?? "{}") as {
      ok: boolean;
      data: { work: { title: string } };
    };
    assert.equal(parsedOffline.ok, true);
    assert.equal(parsedOffline.data.work.title, "Offline fallback task");
  } finally {
    if (server.listening) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
    await workService.dispose();
    safeRemoveTree(tempDir);
  }
});
