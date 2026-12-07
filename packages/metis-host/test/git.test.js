import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { MAX_TEXT_BYTES } from "../lib/text.js";

const hostPath = fileURLToPath(new URL("../lib/host.js", import.meta.url));
let nextRpcId = 0;

async function startHost(t) {
  const stateRoot = await mkdtemp(join(tmpdir(), "metis-git-host-"));
  const home = join(stateRoot, "host");
  await mkdir(home, { recursive: true });
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.toUpperCase().startsWith("GIT_"),
    ),
  );
  const child = spawn(process.execPath, [hostPath], {
    env: { ...env, DSH_HOME: home },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let logs = "";
  let input = "";
  let readyResolve;
  const ready = new Promise((resolve) => {
    readyResolve = resolve;
  });
  const exited = new Promise((resolve) => {
    child.once("error", (error) => resolve({ error }));
    child.once("close", (code, signal) => resolve({ code, signal }));
  });

  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    logs += chunk;
  });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    input += chunk;
    let newline = input.indexOf("\n");
    while (newline >= 0) {
      const line = input.slice(0, newline).replace(/\r$/u, "");
      input = input.slice(newline + 1);
      if (line.startsWith("METIS_READY\t")) {
        const [, webUrl, authUrl] = line.split("\t");
        readyResolve({ webUrl, authUrl });
      } else {
        logs += `${line}\n`;
      }
      newline = input.indexOf("\n");
    }
  });

  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await exited;
    await rm(stateRoot, { recursive: true, force: true });
  });

  const booted = await Promise.race([
    ready,
    exited.then((status) => ({ status })),
  ]);
  assert.ok(
    booted.webUrl,
    `host exited before ready: ${JSON.stringify(booted)}\n${logs}`,
  );
  const connect = await fetch(booted.authUrl, {
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  assert.equal(connect.status, 302);
  const setCookie = connect.headers.get("set-cookie");
  assert.ok(setCookie);
  const cookie = setCookie.split(";", 1)[0];

  const rpc = async (method, request) => {
    const rpcId = `metis-git-test:${method}:${nextRpcId++}`;
    const response = await fetch(new URL(`/api/${method}`, booted.webUrl), {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({
        type: "client-request",
        rpcId,
        method,
        payload: { args: { request } },
      }),
      signal: AbortSignal.timeout(15_000),
    });
    assert.equal(response.status, 200);
    const envelope = await response.json();
    assert.equal(envelope.type, "server-response");
    assert.equal(envelope.rpcId, rpcId);
    return envelope.result;
  };

  return { rpc };
}

function makeGitRunner(repo, sandbox) {
  const env = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.toUpperCase().startsWith("GIT_"),
      ),
    ),
    HOME: sandbox,
    XDG_CONFIG_HOME: sandbox,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  return (...args) =>
    execFileSync("git", args, {
      cwd: repo,
      env,
      timeout: 10_000,
    });
}

test(
  "git/diff returns structured budget-exceeded for whole-repo overflow and supports per-file tracked, untracked, binary, and path checks",
  { timeout: 60_000 },
  async (t) => {
    const { rpc } = await startHost(t);
    const sandbox = await mkdtemp(join(tmpdir(), "metis-git-budget-"));
    t.after(() => rm(sandbox, { recursive: true, force: true }));

    const repo = join(sandbox, "repo");
    const outside = join(sandbox, "outside.txt");
    await mkdir(join(repo, "nested"), { recursive: true });
    await writeFile(outside, "outside secret\n");

    const git = makeGitRunner(repo, sandbox);
    git("init", "--quiet", "--template=");
    await writeFile(join(repo, "small.txt"), "before small\n");
    await writeFile(join(repo, "huge.txt"), "seed\n");
    git("add", "--", ".");
    git(
      "-c",
      "user.name=Metis Test",
      "-c",
      "user.email=metis@example.test",
      "commit",
      "--quiet",
      "-m",
      "initial",
    );

    // Modify small tracked file and blow the 512 KiB budget with a huge tracked UTF-8 file.
    await writeFile(join(repo, "small.txt"), "after small\n");
    const utf8Line = "中文测试行-😀-0123456789abcdef\n";
    const hugeContent = utf8Line.repeat(Math.ceil((MAX_TEXT_BYTES + 128 * 1024) / Buffer.byteLength(utf8Line, "utf8")));
    await writeFile(join(repo, "huge.txt"), hugeContent);

    // Add untracked files: text, huge text, binary (NUL), binary (invalid UTF-8).
    await writeFile(join(repo, "nested", "new.txt"), "alpha\nbeta\n");
    const hugeUntracked = "untracked-中文-行-0123456789\n".repeat(25_000);
    await writeFile(join(repo, "huge-untracked.txt"), hugeUntracked);
    const binaryNul = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]);
    await writeFile(join(repo, "image.bin"), binaryNul);
    const binaryInvalidUtf8 = Buffer.from([0x66, 0x6f, 0x6f, 0xff, 0xfe, 0x80]);
    await writeFile(join(repo, "invalid-utf8.bin"), binaryInvalidUtf8);

    if (process.platform !== "win32") {
      await symlink(outside, join(repo, "escape-link"));
      await symlink(sandbox, join(repo, "escape-dir"));
      await symlink("small.txt", join(repo, "internal-link"));
    }

    const opened = await rpc("project/open", { path: repo });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const { projectId } = opened.value;

    // 1. Whole-repo git/diff exceeds 512 KiB -> structured git/budget-exceeded.
    const whole = await rpc("git/diff", { projectId });
    assert.equal(whole.ok, false, "whole-repo diff should fail with budget-exceeded");
    assert.equal(whole.error.code, "git/budget-exceeded");
    assert.equal(whole.error.details.limitBytes, MAX_TEXT_BYTES);
    assert.equal(whole.error.details.operation, "diff");
    assert.equal(whole.error.details.projectId, projectId);

    // 2. Per-file git/diff on small tracked file still succeeds despite huge sibling.
    const smallDiff = await rpc("git/diff", { projectId, path: "small.txt" });
    assert.equal(smallDiff.ok, true, JSON.stringify(smallDiff));
    assert.equal(smallDiff.value.truncated, false);
    assert.equal(smallDiff.value.untracked, false);
    assert.equal(smallDiff.value.binary, false);
    assert.equal(smallDiff.value.totalBytes, Buffer.byteLength(smallDiff.value.patch, "utf8"));
    assert.match(smallDiff.value.patch, /^-before small\n\+after small$/mu);

    // 3. Per-file git/diff on huge tracked file rejects by default with git/budget-exceeded.
    const hugeStrict = await rpc("git/diff", { projectId, path: "huge.txt" });
    assert.equal(hugeStrict.ok, false);
    assert.equal(hugeStrict.error.code, "git/budget-exceeded");
    assert.equal(hugeStrict.error.details.limitBytes, MAX_TEXT_BYTES);
    assert.equal(hugeStrict.error.details.path, "huge.txt");

    // 4. Per-file git/diff on huge tracked file with allowTruncated returns UTF-8-safe bounded prefix.
    const hugePreview = await rpc("git/diff", {
      projectId,
      path: "huge.txt",
      allowTruncated: true,
    });
    assert.equal(hugePreview.ok, true, JSON.stringify(hugePreview));
    assert.equal(hugePreview.value.truncated, true);
    assert.equal(hugePreview.value.untracked, false);
    assert.equal(hugePreview.value.binary, false);
    assert.equal(hugePreview.value.limitBytes, MAX_TEXT_BYTES);
    assert.ok(hugePreview.value.patch.length > 0);
    assert.ok(
      Buffer.byteLength(hugePreview.value.patch, "utf8") <= MAX_TEXT_BYTES,
      "truncated tracked patch must stay within 512 KiB",
    );
    assert.ok(hugePreview.value.patch.endsWith("\n"));
    assert.equal(hugePreview.value.patch.includes("\ufffd"), false);
    assert.match(hugePreview.value.patch, /^diff --git a\/huge\.txt b\/huge\.txt$/mu);

    // 5. Per-file git/diff on untracked text file synthesizes valid unified diff.
    const untrackedText = await rpc("git/diff", {
      projectId,
      path: "nested/new.txt",
    });
    assert.equal(untrackedText.ok, true, JSON.stringify(untrackedText));
    assert.equal(untrackedText.value.untracked, true);
    assert.equal(untrackedText.value.truncated, false);
    assert.equal(untrackedText.value.binary, false);
    assert.equal(untrackedText.value.totalBytes, Buffer.byteLength("alpha\nbeta\n", "utf8"));
    assert.equal(
      untrackedText.value.patch,
      [
        "diff --git a/nested/new.txt b/nested/new.txt",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/nested/new.txt",
        "@@ -0,0 +1,2 @@",
        "+alpha",
        "+beta",
        "",
      ].join("\n"),
    );

    // 6. Per-file git/diff on huge untracked text file: strict throws budget-exceeded, allowTruncated returns bounded preview.
    const hugeUntrackedBytes = Buffer.byteLength(hugeUntracked, "utf8");
    const untrackedStrict = await rpc("git/diff", {
      projectId,
      path: "huge-untracked.txt",
    });
    assert.equal(untrackedStrict.ok, false);
    assert.equal(untrackedStrict.error.code, "git/budget-exceeded");
    assert.equal(untrackedStrict.error.details.limitBytes, MAX_TEXT_BYTES);
    assert.equal(untrackedStrict.error.details.actualBytes, hugeUntrackedBytes);
    assert.equal(untrackedStrict.error.details.path, "huge-untracked.txt");

    const untrackedPreview = await rpc("git/diff", {
      projectId,
      path: "huge-untracked.txt",
      allowTruncated: true,
    });
    assert.equal(untrackedPreview.ok, true, JSON.stringify(untrackedPreview));
    assert.equal(untrackedPreview.value.untracked, true);
    assert.equal(untrackedPreview.value.truncated, true);
    assert.equal(untrackedPreview.value.binary, false);
    assert.equal(untrackedPreview.value.totalBytes, hugeUntrackedBytes);
    assert.equal(untrackedPreview.value.limitBytes, MAX_TEXT_BYTES);
    assert.ok(
      Buffer.byteLength(untrackedPreview.value.patch, "utf8") <= MAX_TEXT_BYTES,
      "truncated untracked patch must stay within 512 KiB",
    );
    assert.ok(untrackedPreview.value.patch.endsWith("\n"));
    assert.equal(untrackedPreview.value.patch.includes("\ufffd"), false);
    assert.match(
      untrackedPreview.value.patch,
      /^diff --git a\/huge-untracked\.txt b\/huge-untracked\.txt\nnew file mode 100644\n--- \/dev\/null\n\+\+\+ b\/huge-untracked\.txt\n@@ -0,0 \+1,\d+ @@\n\+untracked-中文-行-0123456789\n/u,
    );

    // 7. Untracked binary files (both NUL and invalid UTF-8) return clean metadata.
    const binNulRes = await rpc("git/diff", { projectId, path: "image.bin" });
    assert.equal(binNulRes.ok, true, JSON.stringify(binNulRes));
    assert.deepEqual(binNulRes.value, {
      patch: "",
      truncated: false,
      binary: true,
      untracked: true,
      totalBytes: binaryNul.byteLength,
      limitBytes: MAX_TEXT_BYTES,
    });

    const binUtf8Res = await rpc("git/diff", {
      projectId,
      path: "invalid-utf8.bin",
    });
    assert.equal(binUtf8Res.ok, true, JSON.stringify(binUtf8Res));
    assert.deepEqual(binUtf8Res.value, {
      patch: "",
      truncated: false,
      binary: true,
      untracked: true,
      totalBytes: binaryInvalidUtf8.byteLength,
      limitBytes: MAX_TEXT_BYTES,
    });

    // 8. Safe internal symlink reports symlink mode/target without following outside;
    // traversal, absolute paths, control chars, and symlink escapes are rejected.
    if (process.platform !== "win32") {
      const internalLink = await rpc("git/diff", {
        projectId,
        path: "internal-link",
      });
      assert.equal(internalLink.ok, true, JSON.stringify(internalLink));
      assert.equal(internalLink.value.untracked, true);
      assert.match(internalLink.value.patch, /^new file mode 120000$/mu);
      assert.match(internalLink.value.patch, /^\+small\.txt$/mu);
    }

    const outsideCandidates = ["../outside.txt", "nested/../../outside.txt", "/etc/passwd"];
    if (process.platform !== "win32") {
      outsideCandidates.push("escape-link", "escape-dir/outside.txt");
    }
    for (const candidate of outsideCandidates) {
      const rejected = await rpc("git/diff", { projectId, path: candidate });
      assert.equal(rejected.ok, false, `must reject ${candidate}`);
      assert.equal(rejected.error.code, "project/path-outside", candidate);
    }

    for (const bad of ["", "bad\npath", "bad\0path", "."]) {
      const rejected = await rpc("git/diff", { projectId, path: bad });
      assert.equal(rejected.ok, false, `must reject malformed path ${JSON.stringify(bad)}`);
      assert.equal(rejected.error.code, "gateway/bad-request");
    }
  },
);

test(
  "git/status returns structured git/budget-exceeded when porcelain output exceeds 512 KiB",
  { timeout: 60_000 },
  async (t) => {
    const { rpc } = await startHost(t);
    const sandbox = await mkdtemp(join(tmpdir(), "metis-git-status-budget-"));
    t.after(() => rm(sandbox, { recursive: true, force: true }));

    const repo = join(sandbox, "repo");
    await mkdir(repo, { recursive: true });
    const git = makeGitRunner(repo, sandbox);
    git("init", "--quiet", "--template=");

    // Create nested directories with long names so porcelain status easily exceeds 512 KiB
    // while keeping total file count modest (~3000 files).
    const longDir = join(
      repo,
      "d".repeat(80),
      "e".repeat(80),
    );
    await mkdir(longDir, { recursive: true });
    const prefix = "f".repeat(40);
    await Promise.all(
      Array.from(
        { length: 2800 },
        (_, i) => writeFile(join(longDir, `${prefix}-${String(i).padStart(4, "0")}.txt`), ""),
      ),
    );

    const opened = await rpc("project/open", { path: repo });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const status = await rpc("git/status", { projectId: opened.value.projectId });
    assert.equal(status.ok, false);
    assert.equal(status.error.code, "git/budget-exceeded");
    assert.equal(status.error.details.limitBytes, MAX_TEXT_BYTES);
    assert.equal(status.error.details.operation, "status");
  },
);

test(
  "git/diff handles large tracked binary, leading-dash and magic filenames, empty untracked, patch expansion budget, and subdir repoPrefix",
  { timeout: 60_000 },
  async (t) => {
    const { rpc } = await startHost(t);
    const sandbox = await mkdtemp(join(tmpdir(), "metis-git-edge-"));
    t.after(() => rm(sandbox, { recursive: true, force: true }));

    const repo = join(sandbox, "repo");
    const subdir = join(repo, "packages", "foo");
    await mkdir(subdir, { recursive: true });

    const git = makeGitRunner(repo, sandbox);
    git("init", "--quiet", "--template=");

    const initialBin = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe]);
    await writeFile(join(repo, "tracked.bin"), initialBin);
    await writeFile(join(repo, "-flag.txt"), "before flag\n");
    await writeFile(join(repo, "sibling.txt"), "before sibling\n");
    await writeFile(join(subdir, "inside.txt"), "before inside\n");
    const magicName = ":(glob)*.txt";
    if (process.platform !== "win32") {
      await writeFile(join(repo, magicName), "before magic\n");
    }

    git("add", "--", ".");
    git(
      "-c",
      "user.name=Metis Test",
      "-c",
      "user.email=metis@example.test",
      "commit",
      "--quiet",
      "-m",
      "initial",
    );

    // Replace tracked.bin with a > 512 KiB binary payload so --binary would blow maxBuffer.
    const largeBin = Buffer.alloc(MAX_TEXT_BYTES + 64 * 1024);
    for (let i = 0; i < largeBin.byteLength; i += 1) {
      largeBin[i] = i % 251;
    }
    largeBin[0] = 0x00;
    await writeFile(join(repo, "tracked.bin"), largeBin);
    await writeFile(join(repo, "-flag.txt"), "after flag\n");
    await writeFile(join(repo, "sibling.txt"), "after sibling\n");
    await writeFile(join(subdir, "inside.txt"), "after inside\n");
    await writeFile(join(repo, "empty.txt"), "");
    // File fits inside 512 KiB (500,000 bytes), but adding '+' per line pushes patch past 512 KiB.
    const denseLines = "x\n".repeat(250_000);
    assert.ok(Buffer.byteLength(denseLines, "utf8") <= MAX_TEXT_BYTES);
    await writeFile(join(repo, "dense-untracked.txt"), denseLines);
    if (process.platform !== "win32") {
      await writeFile(join(repo, magicName), "after magic\n");
    }

    const openedRoot = await rpc("project/open", { path: repo });
    assert.equal(openedRoot.ok, true, JSON.stringify(openedRoot));
    const rootProjectId = openedRoot.value.projectId;

    // 1. Large tracked binary file returns binary metadata with empty patch (strict and allowTruncated).
    for (const allowTruncated of [false, true]) {
      const binDiff = await rpc("git/diff", {
        projectId: rootProjectId,
        path: "tracked.bin",
        allowTruncated,
      });
      assert.equal(binDiff.ok, true, JSON.stringify(binDiff));
      assert.deepEqual(binDiff.value, {
        patch: "",
        truncated: false,
        binary: true,
        untracked: false,
        limitBytes: MAX_TEXT_BYTES,
      });
    }

    // 2. Leading '-' filename is treated as a literal path, not a git CLI flag.
    const flagDiff = await rpc("git/diff", {
      projectId: rootProjectId,
      path: "-flag.txt",
    });
    assert.equal(flagDiff.ok, true, JSON.stringify(flagDiff));
    assert.equal(flagDiff.value.binary, false);
    assert.equal(flagDiff.value.untracked, false);
    assert.match(flagDiff.value.patch, /^-before flag\n\+after flag$/mu);

    // 3. Git pathspec magic filename matches only the literal file, not sibling *.txt files.
    if (process.platform !== "win32") {
      const magicDiff = await rpc("git/diff", {
        projectId: rootProjectId,
        path: magicName,
      });
      assert.equal(magicDiff.ok, true, JSON.stringify(magicDiff));
      assert.equal(magicDiff.value.binary, false);
      assert.equal(magicDiff.value.untracked, false);
      assert.match(magicDiff.value.patch, /^-before magic\n\+after magic$/mu);
      assert.equal(magicDiff.value.patch.includes("sibling.txt"), false);
    }

    // 4. Empty untracked file synthesizes a header-only new-file patch.
    const emptyDiff = await rpc("git/diff", {
      projectId: rootProjectId,
      path: "empty.txt",
    });
    assert.equal(emptyDiff.ok, true, JSON.stringify(emptyDiff));
    assert.equal(emptyDiff.value.untracked, true);
    assert.equal(emptyDiff.value.truncated, false);
    assert.equal(emptyDiff.value.binary, false);
    assert.equal(emptyDiff.value.totalBytes, 0);
    assert.equal(
      emptyDiff.value.patch,
      [
        "diff --git a/empty.txt b/empty.txt",
        "new file mode 100644",
        "--- /dev/null",
        "+++ b/empty.txt",
        "",
      ].join("\n"),
    );

    // 5. Untracked file <= 512 KiB whose synthesized patch exceeds 512 KiB omits actualBytes.
    const denseStrict = await rpc("git/diff", {
      projectId: rootProjectId,
      path: "dense-untracked.txt",
    });
    assert.equal(denseStrict.ok, false);
    assert.equal(denseStrict.error.code, "git/budget-exceeded");
    assert.equal(denseStrict.error.details.limitBytes, MAX_TEXT_BYTES);
    assert.equal(denseStrict.error.details.actualBytes, undefined);
    assert.equal(denseStrict.error.details.path, "dense-untracked.txt");

    // 6. git/status omits repoPrefix at repo root and returns normalized repoPrefix in a subdirectory.
    const rootStatus = await rpc("git/status", { projectId: rootProjectId });
    assert.equal(rootStatus.ok, true, JSON.stringify(rootStatus));
    assert.equal(rootStatus.value.repoPrefix, undefined);

    const openedSubdir = await rpc("project/open", { path: subdir });
    assert.equal(openedSubdir.ok, true, JSON.stringify(openedSubdir));
    const subdirStatus = await rpc("git/status", { projectId: openedSubdir.value.projectId });
    assert.equal(subdirStatus.ok, true, JSON.stringify(subdirStatus));
    assert.equal(subdirStatus.value.repoPrefix, "packages/foo");
    assert.equal(subdirStatus.value.status.includes("packages/foo/inside.txt"), true);
  },
);
