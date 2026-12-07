import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { MAX_TEXT_BYTES } from "../lib/text.js";

const hostPath = fileURLToPath(new URL("../lib/host.js", import.meta.url));
let nextRpcId = 0;

async function startHost(t) {
  const stateRoot = await mkdtemp(join(tmpdir(), "metis-project-host-"));
  const home = join(stateRoot, "host");
  await mkdir(home, { recursive: true });
  const child = spawn(process.execPath, [hostPath], {
    env: { ...process.env, DSH_HOME: home },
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
    const rpcId = `metis-project-test:${method}:${nextRpcId++}`;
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

test(
  "project/read and project/write enforce structured budget-exceeded errors and bounded UTF-8 previews",
  { timeout: 60_000 },
  async (t) => {
    const { rpc } = await startHost(t);
    const project = await mkdtemp(join(tmpdir(), "metis-project-budget-"));
    t.after(() => rm(project, { recursive: true, force: true }));

    const smallContent = "hello 世界\n";
    await writeFile(join(project, "small.txt"), smallContent);

    // Build a > 512 KiB file with 4-byte emoji characters so cutting at MAX_TEXT_BYTES
    // lands mid-codepoint unless properly trimmed.
    const unit = "😀中a"; // 4 + 3 + 1 = 8 bytes; prepend 1 byte so 524288 falls inside an emoji!
    const hugeContent = `x${unit.repeat(Math.ceil((MAX_TEXT_BYTES + 4096) / Buffer.byteLength(unit, "utf8")))}`;
    const hugeBytes = Buffer.byteLength(hugeContent, "utf8");
    await writeFile(join(project, "huge.txt"), hugeContent);

    const binaryBuf = Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]);
    await writeFile(join(project, "binary.dat"), binaryBuf);

    const opened = await rpc("project/open", { path: project });
    assert.equal(opened.ok, true, JSON.stringify(opened));
    const { projectId } = opened.value;

    // 1. Default project/read on small file returns full content + metadata.
    const small = await rpc("project/read", { projectId, path: "small.txt" });
    assert.equal(small.ok, true, JSON.stringify(small));
    assert.equal(small.value.content, smallContent);
    assert.equal(small.value.truncated, false);
    assert.equal(small.value.totalBytes, Buffer.byteLength(smallContent, "utf8"));
    assert.equal(small.value.limitBytes, MAX_TEXT_BYTES);
    assert.equal(small.value.binary, false);

    // 2. Default project/read on > 512 KiB file throws project/budget-exceeded.
    const strictHuge = await rpc("project/read", { projectId, path: "huge.txt" });
    assert.equal(strictHuge.ok, false);
    assert.equal(strictHuge.error.code, "project/budget-exceeded");
    assert.equal(strictHuge.error.details.limitBytes, MAX_TEXT_BYTES);
    assert.equal(strictHuge.error.details.actualBytes, hugeBytes);
    assert.equal(strictHuge.error.details.path, "huge.txt");
    assert.equal(strictHuge.error.details.projectId, projectId);

    // 3. project/read with allowTruncated: true returns valid UTF-8-safe bounded prefix <= 512 KiB.
    const truncatedHuge = await rpc("project/read", {
      projectId,
      path: "huge.txt",
      allowTruncated: true,
    });
    assert.equal(truncatedHuge.ok, true, JSON.stringify(truncatedHuge));
    assert.equal(truncatedHuge.value.truncated, true);
    assert.equal(truncatedHuge.value.totalBytes, hugeBytes);
    assert.equal(truncatedHuge.value.limitBytes, MAX_TEXT_BYTES);
    assert.equal(truncatedHuge.value.binary, false);
    assert.ok(Buffer.byteLength(truncatedHuge.value.content, "utf8") <= MAX_TEXT_BYTES);
    assert.ok(Buffer.byteLength(truncatedHuge.value.content, "utf8") >= MAX_TEXT_BYTES - 3);
    assert.equal(truncatedHuge.value.content.includes("\ufffd"), false);
    assert.ok(hugeContent.startsWith(truncatedHuge.value.content));

    // 4. project/read with allowTruncated: true and custom maxBytes clamps cleanly and respects UTF-8.
    const customMax = await rpc("project/read", {
      projectId,
      path: "huge.txt",
      allowTruncated: true,
      maxBytes: 4, // 'x' (1) + first 3 bytes of '😀' (4) -> trims cleanly to "x".
    });
    assert.equal(customMax.ok, true, JSON.stringify(customMax));
    assert.equal(customMax.value.content, "x");
    assert.equal(customMax.value.truncated, true);
    assert.equal(customMax.value.totalBytes, hugeBytes);
    assert.equal(customMax.value.limitBytes, 4);
    assert.equal(customMax.value.binary, false);

    // maxBytes > MAX_TEXT_BYTES is clamped to MAX_TEXT_BYTES.
    const clampedMax = await rpc("project/read", {
      projectId,
      path: "huge.txt",
      allowTruncated: true,
      maxBytes: MAX_TEXT_BYTES * 4,
    });
    assert.equal(clampedMax.ok, true, JSON.stringify(clampedMax));
    assert.equal(clampedMax.value.limitBytes, MAX_TEXT_BYTES);
    assert.equal(clampedMax.value.truncated, true);

    // 5. project/read with allowTruncated: true on binary file returns binary: true without crashing.
    const binaryRead = await rpc("project/read", {
      projectId,
      path: "binary.dat",
      allowTruncated: true,
    });
    assert.equal(binaryRead.ok, true, JSON.stringify(binaryRead));
    assert.deepEqual(binaryRead.value, {
      content: "",
      truncated: false,
      totalBytes: binaryBuf.byteLength,
      limitBytes: MAX_TEXT_BYTES,
      binary: true,
    });

    // 6. project/write > 512 KiB throws project/budget-exceeded.
    const oversizedWrite = "a".repeat(MAX_TEXT_BYTES + 1);
    const writeRes = await rpc("project/write", {
      projectId,
      path: "small.txt",
      content: oversizedWrite,
    });
    assert.equal(writeRes.ok, false);
    assert.equal(writeRes.error.code, "project/budget-exceeded");
    assert.equal(writeRes.error.details.limitBytes, MAX_TEXT_BYTES);
    assert.equal(writeRes.error.details.actualBytes, MAX_TEXT_BYTES + 1);
    assert.equal(writeRes.error.details.path, "small.txt");
    assert.equal(writeRes.error.details.projectId, projectId);
  },
);
