import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import {
  HOST_FILES_PATH,
  HOST_FILE_PATH,
  MAX_WORKSPACE_FILE_WRITE_BYTES,
  WORKSPACE_FILES_PATH,
  WORKSPACE_FILE_PATH,
  createWorkspaceFilesFetchHandler,
  listHostFiles,
  listWorkspaceFiles,
  readHostFile,
  readWorkspaceFile,
  writeWorkspaceFile,
} from "../src/workspace-files.ts";
import { apply } from "../dist/index.js";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function trySymlink(
  target: string,
  linkPath: string,
  type: "file" | "dir",
): boolean {
  try {
    symlinkSync(target, linkPath, type);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (process.platform === "win32" && code === "EPERM") {
      return false;
    }
    throw error;
  }
}

test("listWorkspaceFiles lists root and nested dirs, sorts dirs before files case-insensitively, skips .git, keeps dotfiles", async () => {
  const dir = makeTempDir("metis-ws-files-list-");
  try {
    mkdirSync(join(dir, ".git", "objects"), { recursive: true });
    mkdirSync(join(dir, ".github"), { recursive: true });
    mkdirSync(join(dir, "src", "Components"), { recursive: true });
    mkdirSync(join(dir, "Apps"), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "node_modules/\n", "utf8");
    writeFileSync(join(dir, ".env.example"), "FOO=bar\n", "utf8");
    writeFileSync(join(dir, "README.md"), "# Metis\n", "utf8");
    writeFileSync(join(dir, "package.json"), '{"name":"demo"}\n', "utf8");
    writeFileSync(join(dir, "..notes.txt"), "leading dots allowed\n", "utf8");
    writeFileSync(join(dir, "src", "index.ts"), "export const x = 1;\n", "utf8");
    writeFileSync(
      join(dir, "src", "Components", "App.tsx"),
      "export function App() { return null }\n",
      "utf8",
    );

    const root = await listWorkspaceFiles(dir);
    assert.equal(root.path, "");
    assert.equal(root.truncated, false);
    assert.deepEqual(
      root.entries.map((e) => ({ name: e.name, path: e.path, type: e.type })),
      [
        { name: ".github", path: ".github", type: "directory" },
        { name: "Apps", path: "Apps", type: "directory" },
        { name: "src", path: "src", type: "directory" },
        { name: "..notes.txt", path: "..notes.txt", type: "file" },
        { name: ".env.example", path: ".env.example", type: "file" },
        { name: ".gitignore", path: ".gitignore", type: "file" },
        { name: "package.json", path: "package.json", type: "file" },
        { name: "README.md", path: "README.md", type: "file" },
      ],
    );
    assert.equal(
      root.entries.find((e) => e.name === ".git"),
      undefined,
    );
    const pkgEntry = root.entries.find((e) => e.name === "package.json");
    assert.equal(pkgEntry?.size, Buffer.byteLength('{"name":"demo"}\n'));
    const appsEntry = root.entries.find((e) => e.name === "Apps");
    assert.equal(appsEntry?.size, undefined);

    // Explicit "." and "./" map to root
    const dotRoot = await listWorkspaceFiles(dir, ".");
    assert.equal(dotRoot.path, "");
    assert.equal(dotRoot.entries.length, root.entries.length);

    // Nested directory listing
    const srcList = await listWorkspaceFiles(dir, "src/");
    assert.equal(srcList.path, "src");
    assert.equal(srcList.truncated, false);
    assert.deepEqual(
      srcList.entries.map((e) => ({ name: e.name, path: e.path, type: e.type })),
      [
        { name: "Components", path: "src/Components", type: "directory" },
        { name: "index.ts", path: "src/index.ts", type: "file" },
      ],
    );

    // Deeply nested directory
    const compList = await listWorkspaceFiles(dir, "src/Components");
    assert.equal(compList.path, "src/Components");
    assert.deepEqual(
      compList.entries.map((e) => ({ name: e.name, path: e.path, type: e.type })),
      [{ name: "App.tsx", path: "src/Components/App.tsx", type: "file" }],
    );

    // maxEntries truncation
    const capped = await listWorkspaceFiles(dir, "", { maxEntries: 3 });
    assert.equal(capped.truncated, true);
    assert.equal(capped.entries.length, 3);
    assert.deepEqual(
      capped.entries.map((e) => e.name),
      [".github", "Apps", "src"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readWorkspaceFile reads full text, empty files, CRLF files, and 1-based inclusive line ranges", async () => {
  const dir = makeTempDir("metis-ws-files-read-");
  try {
    mkdirSync(join(dir, "src"), { recursive: true });
    const sample = "line 1\nline 2\nline 3\nline 4\nline 5\n";
    writeFileSync(join(dir, "src", "sample.txt"), sample, "utf8");
    writeFileSync(join(dir, "empty.txt"), "", "utf8");
    writeFileSync(join(dir, "crlf.txt"), "a\r\nb\r\nc\r\n", "utf8");
    writeFileSync(join(dir, "..dotfile.txt"), "safe leading dots\n", "utf8");

    // Full read
    const full = await readWorkspaceFile(dir, "src/sample.txt");
    assert.deepEqual(full, {
      path: "src/sample.txt",
      text: sample,
      binary: false,
      truncated: false,
      totalLines: 5,
      lines: 5,
      startLine: 1,
      endLine: 5,
      eof: true,
      size: Buffer.byteLength(sample),
    });

    // Empty file
    const empty = await readWorkspaceFile(dir, "empty.txt");
    assert.deepEqual(empty, {
      path: "empty.txt",
      text: "",
      binary: false,
      truncated: false,
      totalLines: 0,
      lines: 0,
      startLine: 1,
      endLine: 0,
      eof: true,
      size: 0,
    });

    // Line range middle slice
    const mid = await readWorkspaceFile(dir, "src/sample.txt", {
      startLine: 2,
      endLine: 4,
    });
    assert.deepEqual(mid, {
      path: "src/sample.txt",
      text: "line 2\nline 3\nline 4",
      binary: false,
      truncated: false,
      totalLines: 5,
      lines: 3,
      startLine: 2,
      endLine: 4,
      eof: false,
      size: Buffer.byteLength(sample),
    });

    // Line range reaching EOF (endLine > totalLines)
    const tail = await readWorkspaceFile(dir, "src/sample.txt", {
      startLine: 4,
      endLine: 99,
    });
    assert.deepEqual(tail, {
      path: "src/sample.txt",
      text: "line 4\nline 5",
      binary: false,
      truncated: false,
      totalLines: 5,
      lines: 2,
      startLine: 4,
      endLine: 5,
      eof: true,
      size: Buffer.byteLength(sample),
    });

    // startLine past EOF
    const pastEof = await readWorkspaceFile(dir, "src/sample.txt", {
      startLine: 10,
      endLine: 20,
    });
    assert.equal(pastEof.text, "");
    assert.equal(pastEof.lines, 0);
    assert.equal(pastEof.totalLines, 5);
    assert.equal(pastEof.eof, true);

    // CRLF range slice
    const crlfRange = await readWorkspaceFile(dir, "crlf.txt", {
      startLine: 2,
      endLine: 3,
    });
    assert.equal(crlfRange.text, "b\nc");
    assert.equal(crlfRange.totalLines, 3);
    assert.equal(crlfRange.lines, 2);
    assert.equal(crlfRange.eof, true);

    // Filename starting with ".." inside cwd is allowed
    const leadingDots = await readWorkspaceFile(dir, "..dotfile.txt");
    assert.equal(leadingDots.text, "safe leading dots\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readWorkspaceFile detects binary files and truncates oversized files cleanly on UTF-8 boundaries", async () => {
  const dir = makeTempDir("metis-ws-files-bin-");
  try {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    writeFileSync(join(dir, "image.png"), pngBytes);

    const binRes = await readWorkspaceFile(dir, "image.png");
    assert.deepEqual(binRes, {
      path: "image.png",
      text: null,
      binary: true,
      truncated: false,
      totalLines: 0,
      lines: 0,
      eof: true,
      size: pngBytes.length,
    });

    // Multi-byte UTF-8 truncation: each Chinese char is 3 bytes
    const cjkContent = "你好世界测试文本\n第二行内容\n";
    writeFileSync(join(dir, "large.txt"), cjkContent, "utf8");
    const totalSize = Buffer.byteLength(cjkContent, "utf8");

    // Cut at 7 bytes: 2 full 3-byte chars ("你好" = 6 bytes) + 1 incomplete lead byte -> cleanly trimmed to "你好"
    const truncated = await readWorkspaceFile(dir, "large.txt", { maxBytes: 7 });
    assert.equal(truncated.binary, false);
    assert.equal(truncated.truncated, true);
    assert.equal(truncated.eof, false);
    assert.equal(truncated.size, totalSize);
    assert.equal(truncated.text, "你好");
    assert.ok(!truncated.text.includes("\uFFFD"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("security: rejects path traversal and symlink escapes outside cwd, allows in-workspace symlinks", async () => {
  const root = makeTempDir("metis-ws-files-sec-");
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  try {
    mkdirSync(join(workspace, "sub"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(workspace, "sub", "inside.txt"), "inside ok\n", "utf8");
    writeFileSync(join(outside, "secret.txt"), "top secret\n", "utf8");

    const handler = createWorkspaceFilesFetchHandler();

    // Traversal via ../ on list
    const listTraversal = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_FILES_PATH}?cwd=${encodeURIComponent(workspace)}&dir=${encodeURIComponent("../outside")}`,
      ),
    );
    assert.equal(listTraversal.status, 403);
    assert.equal(((await listTraversal.json()) as { code: string }).code, "PATH_OUTSIDE_WORKSPACE");

    // Traversal via nested .. on read
    const readTraversal = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_FILE_PATH}?cwd=${encodeURIComponent(workspace)}&path=${encodeURIComponent("sub/../../outside/secret.txt")}`,
      ),
    );
    assert.equal(readTraversal.status, 403);
    assert.equal(((await readTraversal.json()) as { code: string }).code, "PATH_OUTSIDE_WORKSPACE");

    // Traversal via backslash on read
    const backslashTraversal = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_FILE_PATH}?cwd=${encodeURIComponent(workspace)}&path=${encodeURIComponent("..\\outside\\secret.txt")}`,
      ),
    );
    assert.equal(backslashTraversal.status, 403);

    // Traversal to non-existent target outside cwd still returns 403 (no existence oracle)
    const missingOutside = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_FILE_PATH}?cwd=${encodeURIComponent(workspace)}&path=${encodeURIComponent("../outside/does-not-exist.txt")}`,
      ),
    );
    assert.equal(missingOutside.status, 403);

    // Absolute path rejected with 400
    const absPath = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_FILE_PATH}?cwd=${encodeURIComponent(workspace)}&path=${encodeURIComponent(join(outside, "secret.txt"))}`,
      ),
    );
    assert.equal(absPath.status, 400);
    assert.equal(((await absPath.json()) as { code: string }).code, "INVALID_PATH");

    // Windows drive-relative path (e.g. C:secret.txt) rejected with 400
    const driveRelativeRead = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_FILE_PATH}?cwd=${encodeURIComponent(workspace)}&path=${encodeURIComponent("C:secret.txt")}`,
      ),
    );
    assert.equal(driveRelativeRead.status, 400);
    assert.equal(
      ((await driveRelativeRead.json()) as { code: string }).code,
      "INVALID_PATH",
    );

    const driveRelativeList = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_FILES_PATH}?cwd=${encodeURIComponent(workspace)}&dir=${encodeURIComponent("D:subdir")}`,
      ),
    );
    assert.equal(driveRelativeList.status, 400);
    assert.equal(
      ((await driveRelativeList.json()) as { code: string }).code,
      "INVALID_PATH",
    );

    // Symlink escape tests
    const createdOutsideFileLink = trySymlink(
      join(outside, "secret.txt"),
      join(workspace, "escape-file.txt"),
      "file",
    );
    const createdOutsideDirLink = trySymlink(
      outside,
      join(workspace, "escape-dir"),
      "dir",
    );
    const createdInsideLink = trySymlink(
      join(workspace, "sub", "inside.txt"),
      join(workspace, "inside-link.txt"),
      "file",
    );
    const createdBrokenLink = trySymlink(
      join(workspace, "sub", "nonexistent.txt"),
      join(workspace, "broken-link.txt"),
      "file",
    );
    const createdCwdLink = trySymlink(
      workspace,
      join(root, "workspace-alias"),
      "dir",
    );

    if (createdOutsideFileLink && createdOutsideDirLink && createdInsideLink && createdBrokenLink) {
      // Directory listing omits escaping symlinks and broken symlinks, includes safe in-workspace symlink
      const listed = await listWorkspaceFiles(workspace);
      const names = listed.entries.map((e) => e.name);
      assert.ok(names.includes("sub"));
      assert.ok(names.includes("inside-link.txt"));
      assert.ok(!names.includes("escape-file.txt"));
      assert.ok(!names.includes("escape-dir"));
      assert.ok(!names.includes("broken-link.txt"));

      // Reading escaping file symlink -> 403
      const readEscapeFile = await handler(
        new Request(
          `http://127.0.0.1${WORKSPACE_FILE_PATH}?cwd=${encodeURIComponent(workspace)}&path=escape-file.txt`,
        ),
      );
      assert.equal(readEscapeFile.status, 403);
      assert.equal(((await readEscapeFile.json()) as { code: string }).code, "PATH_OUTSIDE_WORKSPACE");

      // Listing escaping dir symlink -> 403
      const listEscapeDir = await handler(
        new Request(
          `http://127.0.0.1${WORKSPACE_FILES_PATH}?cwd=${encodeURIComponent(workspace)}&dir=escape-dir`,
        ),
      );
      assert.equal(listEscapeDir.status, 403);

      // Reading file through escaping dir symlink -> 403
      const readThroughEscapeDir = await handler(
        new Request(
          `http://127.0.0.1${WORKSPACE_FILE_PATH}?cwd=${encodeURIComponent(workspace)}&path=escape-dir/secret.txt`,
        ),
      );
      assert.equal(readThroughEscapeDir.status, 403);

      // Reading non-existent file through escaping dir symlink -> 403 (not 404)
      const readMissingThroughEscapeDir = await handler(
        new Request(
          `http://127.0.0.1${WORKSPACE_FILE_PATH}?cwd=${encodeURIComponent(workspace)}&path=escape-dir/nope.txt`,
        ),
      );
      assert.equal(readMissingThroughEscapeDir.status, 403);

      // Reading in-workspace symlink -> 200
      const readInsideLink = await handler(
        new Request(
          `http://127.0.0.1${WORKSPACE_FILE_PATH}?cwd=${encodeURIComponent(workspace)}&path=inside-link.txt`,
        ),
      );
      assert.equal(readInsideLink.status, 200);
      assert.equal(((await readInsideLink.json()) as { text: string }).text, "inside ok\n");
    }

    if (createdCwdLink) {
      // Using a symlinked cwd works cleanly
      const viaAlias = await readWorkspaceFile(
        join(root, "workspace-alias"),
        "sub/inside.txt",
      );
      assert.equal(viaAlias.text, "inside ok\n");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("createWorkspaceFilesFetchHandler validates query params, methods, and missing paths", async () => {
  const dir = makeTempDir("metis-ws-files-http-");
  try {
    mkdirSync(join(dir, "folder"), { recursive: true });
    writeFileSync(join(dir, "hello.txt"), "one\ntwo\n", "utf8");
    const handler = createWorkspaceFilesFetchHandler();

    // Method not allowed
    const postList = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_FILES_PATH}?cwd=${encodeURIComponent(dir)}`, {
        method: "POST",
      }),
    );
    assert.equal(postList.status, 405);
    assert.equal(postList.headers.get("allow"), "GET");

    const postRead = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_FILE_PATH}?cwd=${encodeURIComponent(dir)}&path=hello.txt`, {
        method: "POST",
      }),
    );
    assert.equal(postRead.status, 405);

    // Missing / invalid / non-existent / file-as cwd
    assert.equal((await handler(new Request(`http://127.0.0.1${WORKSPACE_FILES_PATH}`))).status, 400);
    assert.equal(
      (await handler(new Request(`http://127.0.0.1${WORKSPACE_FILES_PATH}?cwd=relative/dir`))).status,
      400,
    );
    const missingCwd = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_FILES_PATH}?cwd=${encodeURIComponent(join(dir, "no-such-cwd"))}`,
      ),
    );
    assert.equal(missingCwd.status, 400);
    assert.equal(((await missingCwd.json()) as { code: string }).code, "CWD_NOT_FOUND");

    const fileAsCwd = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_FILES_PATH}?cwd=${encodeURIComponent(join(dir, "hello.txt"))}`,
      ),
    );
    assert.equal(fileAsCwd.status, 400);
    assert.equal(((await fileAsCwd.json()) as { code: string }).code, "CWD_NOT_DIRECTORY");

    // Non-existent dir -> 404 DIR_NOT_FOUND
    const missingDir = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_FILES_PATH}?cwd=${encodeURIComponent(dir)}&dir=missing`,
      ),
    );
    assert.equal(missingDir.status, 404);
    assert.equal(((await missingDir.json()) as { code: string }).code, "DIR_NOT_FOUND");

    // File passed as dir -> 400 NOT_A_DIRECTORY
    const fileAsDir = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_FILES_PATH}?cwd=${encodeURIComponent(dir)}&dir=hello.txt`,
      ),
    );
    assert.equal(fileAsDir.status, 400);
    assert.equal(((await fileAsDir.json()) as { code: string }).code, "NOT_A_DIRECTORY");

    // Missing path on read -> 400 MISSING_PATH
    const missingPath = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_FILE_PATH}?cwd=${encodeURIComponent(dir)}`),
    );
    assert.equal(missingPath.status, 400);
    assert.equal(((await missingPath.json()) as { code: string }).code, "MISSING_PATH");

    // Non-existent file -> 404 FILE_NOT_FOUND
    const missingFile = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_FILE_PATH}?cwd=${encodeURIComponent(dir)}&path=nope.txt`,
      ),
    );
    assert.equal(missingFile.status, 404);
    assert.equal(((await missingFile.json()) as { code: string }).code, "FILE_NOT_FOUND");

    // Directory passed as path (and "." passed as path) -> 400 NOT_A_FILE
    const dirAsFile = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_FILE_PATH}?cwd=${encodeURIComponent(dir)}&path=folder`,
      ),
    );
    assert.equal(dirAsFile.status, 400);
    assert.equal(((await dirAsFile.json()) as { code: string }).code, "NOT_A_FILE");

    const dotAsFile = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_FILE_PATH}?cwd=${encodeURIComponent(dir)}&path=.`,
      ),
    );
    assert.equal(dotAsFile.status, 400);
    assert.equal(((await dotAsFile.json()) as { code: string }).code, "NOT_A_FILE");

    // Invalid line range query params -> 400 INVALID_LINE_RANGE
    for (const qs of [
      "startLine=0",
      "startLine=-1",
      "startLine=abc",
      "endLine=0",
      "startLine=5&endLine=2",
    ]) {
      const badRange = await handler(
        new Request(
          `http://127.0.0.1${WORKSPACE_FILE_PATH}?cwd=${encodeURIComponent(dir)}&path=hello.txt&${qs}`,
        ),
      );
      assert.equal(badRange.status, 400, `expected 400 for ${qs}`);
      assert.equal(((await badRange.json()) as { code: string }).code, "INVALID_LINE_RANGE");
    }

    // Valid HTTP GET read with range
    const okRead = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_FILE_PATH}?cwd=${encodeURIComponent(dir)}&path=hello.txt&startLine=2&endLine=2`,
      ),
    );
    assert.equal(okRead.status, 200);
    assert.equal(okRead.headers.get("cache-control"), "no-store");
    const body = (await okRead.json()) as {
      path: string;
      text: string;
      totalLines: number;
      lines: number;
      startLine: number;
      endLine: number;
      eof: boolean;
    };
    assert.equal(body.path, "hello.txt");
    assert.equal(body.text, "two");
    assert.equal(body.totalLines, 2);
    assert.equal(body.lines, 1);
    assert.equal(body.startLine, 2);
    assert.equal(body.endLine, 2);
    assert.equal(body.eof, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("agent-server apply mounts workspace-files routes on connection.fetch.register and webServer fallback", async () => {
  const dir = makeTempDir("metis-ws-files-apply-");
  try {
    writeFileSync(join(dir, "readme.txt"), "hello metis\n", "utf8");

    // 1. connection.fetch.register mode
    const registeredFetchRoutes: Array<{
      path: string;
      methods: readonly string[];
      requestBody: string;
      fetch: (req: Request) => Promise<Response>;
    }> = [];

    const fetchCtx = {
      webServer: {
        register: () => () => {},
        getOrigin: () => "http://127.0.0.1:4790",
      },
      connection: {
        authenticatedUrl: (base: string) => `${base}?token=secret`,
        authorizeIndex: () => true,
        authorizeConnect: () => {},
        fetch: {
          register: (route: {
            path: string;
            methods: readonly string[];
            requestBody: string;
            fetch: (req: Request) => Promise<Response>;
          }) => {
            registeredFetchRoutes.push(route);
            return () => {};
          },
        },
      },
      effect: (fn: () => (() => void) | void) => {
        fn();
      },
    };

    apply(fetchCtx, { authorizedDevicesFile: join(dir, "devices.json") });

    const listRoute = registeredFetchRoutes.find((r) => r.path === WORKSPACE_FILES_PATH);
    const readRoute = registeredFetchRoutes.find((r) => r.path === WORKSPACE_FILE_PATH);
    assert.ok(listRoute, "expected /api/metis/workspace-files to register");
    assert.ok(readRoute, "expected /api/metis/workspace-file to register");
    assert.deepEqual(listRoute.methods, ["GET"]);
    assert.deepEqual(readRoute.methods, ["GET", "PUT"]);

    const listRes = await listRoute.fetch(
      new Request(`http://127.0.0.1${WORKSPACE_FILES_PATH}?cwd=${encodeURIComponent(dir)}`),
    );
    assert.equal(listRes.status, 200);
    const listJson = (await listRes.json()) as {
      path: string;
      entries: Array<{ name: string; type: string }>;
    };
    assert.equal(listJson.path, "");
    assert.ok(listJson.entries.some((e) => e.name === "readme.txt" && e.type === "file"));

    const readRes = await readRoute.fetch(
      new Request(
        `http://127.0.0.1${WORKSPACE_FILE_PATH}?cwd=${encodeURIComponent(dir)}&path=readme.txt`,
      ),
    );
    assert.equal(readRes.status, 200);
    const readJson = (await readRes.json()) as { text: string; binary: boolean };
    assert.equal(readJson.text, "hello metis\n");
    assert.equal(readJson.binary, false);

    // 2. webServer fallback mode with admission check
    const webRoutes = new Map<
      string,
      (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
    >();
    let admitMode: "owner" | "guest" | "reject401" = "owner";

    const fallbackCtx = {
      webServer: {
        register: (route: {
          path: string;
          handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
        }) => {
          webRoutes.set(route.path, route.handler);
          return () => {};
        },
        getOrigin: () => "http://127.0.0.1:4790",
      },
      connection: {
        admit: () => {
          if (admitMode === "reject401") return { rejection: 401 };
          if (admitMode === "guest") return { peer: { principal: { kind: "guest" } } };
          return { peer: { principal: { kind: "owner" } } };
        },
      },
      effect: (fn: () => (() => void) | void) => {
        fn();
      },
    };

    apply(fallbackCtx, { authorizedDevicesFile: join(dir, "devices-fallback.json") });
    const webReadHandler = webRoutes.get(WORKSPACE_FILE_PATH);
    assert.ok(webReadHandler, "expected webServer fallback route for workspace-file");

    const invokeWeb = async (
      url: string,
    ): Promise<{ status: number; body: string }> => {
      let status = 0;
      let body = "";
      const fakeRes = {
        writeHead(code: number) {
          status = code;
        },
        end(chunk?: string) {
          body = chunk ?? "";
        },
      } as unknown as ServerResponse;
      await webReadHandler(
        { url, method: "GET" } as unknown as IncomingMessage,
        fakeRes,
      );
      return { status, body };
    };

    admitMode = "reject401";
    assert.equal(
      (await invokeWeb(`${WORKSPACE_FILE_PATH}?cwd=${encodeURIComponent(dir)}&path=readme.txt`)).status,
      401,
    );
    admitMode = "guest";
    assert.equal(
      (await invokeWeb(`${WORKSPACE_FILE_PATH}?cwd=${encodeURIComponent(dir)}&path=readme.txt`)).status,
      403,
    );
    admitMode = "owner";
    const ownerRes = await invokeWeb(
      `${WORKSPACE_FILE_PATH}?cwd=${encodeURIComponent(dir)}&path=readme.txt`,
    );
    assert.equal(ownerRes.status, 200);
    assert.equal((JSON.parse(ownerRes.body) as { text: string }).text, "hello metis\n");

    // Verify /api/metis/host-file and /api/metis/host-files also mount on both paths with owner-only auth
    const hostListRoute = registeredFetchRoutes.find((r) => r.path === HOST_FILES_PATH);
    const hostReadRoute = registeredFetchRoutes.find((r) => r.path === HOST_FILE_PATH);
    assert.ok(hostListRoute, "expected /api/metis/host-files to register");
    assert.ok(hostReadRoute, "expected /api/metis/host-file to register");
    assert.deepEqual(hostListRoute.methods, ["GET"]);
    assert.deepEqual(hostReadRoute.methods, ["GET"]);

    const hostReadFetchRes = await hostReadRoute.fetch(
      new Request(`http://127.0.0.1${HOST_FILE_PATH}?path=${encodeURIComponent(join(dir, "readme.txt"))}`),
    );
    assert.equal(hostReadFetchRes.status, 200);
    assert.equal(hostReadFetchRes.headers.get("cache-control"), "no-store");
    const hostReadJson = (await hostReadFetchRes.json()) as { text: string; path: string };
    assert.equal(hostReadJson.text, "hello metis\n");
    assert.equal(hostReadJson.path, realpathSync(join(dir, "readme.txt")));

    const webHostReadHandler = webRoutes.get(HOST_FILE_PATH);
    const webHostListHandler = webRoutes.get(HOST_FILES_PATH);
    assert.ok(webHostReadHandler, "expected webServer fallback route for host-file");
    assert.ok(webHostListHandler, "expected webServer fallback route for host-files");

    const invokeWebOn = async (
      handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
      url: string,
    ): Promise<{ status: number; body: string }> => {
      let status = 0;
      let body = "";
      const fakeRes = {
        writeHead(code: number) {
          status = code;
        },
        end(chunk?: string) {
          body = chunk ?? "";
        },
      } as unknown as ServerResponse;
      await handler({ url, method: "GET" } as unknown as IncomingMessage, fakeRes);
      return { status, body };
    };

    admitMode = "reject401";
    assert.equal(
      (await invokeWebOn(webHostReadHandler, `${HOST_FILE_PATH}?path=${encodeURIComponent(join(dir, "readme.txt"))}`)).status,
      401,
    );
    admitMode = "guest";
    assert.equal(
      (await invokeWebOn(webHostReadHandler, `${HOST_FILE_PATH}?path=${encodeURIComponent(join(dir, "readme.txt"))}`)).status,
      403,
    );
    assert.equal(
      (await invokeWebOn(webHostListHandler, `${HOST_FILES_PATH}?dir=${encodeURIComponent(dir)}`)).status,
      403,
    );
    admitMode = "owner";
    const ownerHostRead = await invokeWebOn(
      webHostReadHandler,
      `${HOST_FILE_PATH}?path=${encodeURIComponent(join(dir, "readme.txt"))}`,
    );
    assert.equal(ownerHostRead.status, 200);
    assert.equal((JSON.parse(ownerHostRead.body) as { text: string }).text, "hello metis\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readHostFile and GET /api/metis/host-file support absolute, tilde, cwd-relative, ranges, binary, truncation, and errors", async () => {
  const root = makeTempDir("metis-host-file-");
  const fakeHome = join(root, "home");
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  try {
    mkdirSync(join(fakeHome, ".metis"), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const cfgPath = join(fakeHome, ".metis", "config.json");
    writeFileSync(cfgPath, '{"a":1}\n{"b":2}\n{"c":3}\n', "utf8");
    const secretPath = join(outside, "notes.txt");
    writeFileSync(secretPath, "alpha\nbeta\ngamma\ndelta\n", "utf8");
    const binPath = join(outside, "blob.bin");
    writeFileSync(binPath, Buffer.from([0x01, 0x02, 0x00, 0x03]));
    const cjkPath = join(outside, "cjk.txt");
    writeFileSync(cjkPath, "你好世界测试\n", "utf8");

    const handler = createWorkspaceFilesFetchHandler({ homeDir: fakeHome });

    // Tilde expansion via HTTP
    const tildeRes = await handler(
      new Request(`http://127.0.0.1${HOST_FILE_PATH}?path=${encodeURIComponent("~/.metis/config.json")}`),
    );
    assert.equal(tildeRes.status, 200);
    assert.equal(tildeRes.headers.get("cache-control"), "no-store");
    const tildeJson = (await tildeRes.json()) as {
      path: string;
      parentDir: string;
      text: string;
      binary: boolean;
      totalLines: number;
      mtimeMs: number;
    };
    const realCfg = realpathSync(cfgPath);
    assert.equal(tildeJson.path, realCfg);
    assert.equal(tildeJson.parentDir, dirname(realCfg));
    assert.equal(tildeJson.text, '{"a":1}\n{"b":2}\n{"c":3}\n');
    assert.equal(tildeJson.binary, false);
    assert.equal(tildeJson.totalLines, 3);
    assert.equal(typeof tildeJson.mtimeMs, "number");

    // Relative path with cwd (../outside/notes.txt) + line range
    const relRes = await handler(
      new Request(
        `http://127.0.0.1${HOST_FILE_PATH}?path=${encodeURIComponent("../outside/notes.txt")}&cwd=${encodeURIComponent(workspace)}&startLine=2&endLine=3`,
      ),
    );
    assert.equal(relRes.status, 200);
    const relJson = (await relRes.json()) as {
      path: string;
      text: string;
      startLine: number;
      endLine: number;
      eof: boolean;
    };
    assert.equal(relJson.path, realpathSync(secretPath));
    assert.equal(relJson.text, "beta\ngamma");
    assert.equal(relJson.startLine, 2);
    assert.equal(relJson.endLine, 3);
    assert.equal(relJson.eof, false);

    // Binary sniffing
    const binRes = await readHostFile(binPath, { homeDir: fakeHome });
    assert.equal(binRes.binary, true);
    assert.equal(binRes.text, null);
    assert.equal(binRes.size, 4);

    // UTF-8 boundary truncation
    const truncRes = await readHostFile(cjkPath, { maxBytes: 7, homeDir: fakeHome });
    assert.equal(truncRes.truncated, true);
    assert.equal(truncRes.text, "你好");
    assert.ok(!truncRes.text?.includes("\uFFFD"));

    // Structured error responses
    const missing = await handler(new Request(`http://127.0.0.1${HOST_FILE_PATH}`));
    assert.equal(missing.status, 400);
    assert.equal(((await missing.json()) as { code: string }).code, "MISSING_PATH");

    const relNoCwd = await handler(
      new Request(`http://127.0.0.1${HOST_FILE_PATH}?path=${encodeURIComponent("../outside/notes.txt")}`),
    );
    assert.equal(relNoCwd.status, 400);
    assert.equal(((await relNoCwd.json()) as { code: string }).code, "INVALID_PATH");

    const notFound = await handler(
      new Request(`http://127.0.0.1${HOST_FILE_PATH}?path=${encodeURIComponent(join(outside, "nope.txt"))}`),
    );
    assert.equal(notFound.status, 404);
    assert.equal(((await notFound.json()) as { code: string }).code, "NOT_FOUND");

    const dirAsFile = await handler(
      new Request(`http://127.0.0.1${HOST_FILE_PATH}?path=${encodeURIComponent(outside)}`),
    );
    assert.equal(dirAsFile.status, 400);
    assert.equal(((await dirAsFile.json()) as { code: string }).code, "NOT_A_FILE");

    const badMethod = await handler(
      new Request(`http://127.0.0.1${HOST_FILE_PATH}?path=${encodeURIComponent(secretPath)}`, {
        method: "POST",
      }),
    );
    assert.equal(badMethod.status, 405);
    assert.equal(badMethod.headers.get("allow"), "GET");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pre-stat regular-file safety rejects FIFOs and character devices before open() without blocking", async () => {
  if (process.platform === "win32") return;

  const dir = makeTempDir("metis-fifo-safety-");
  try {
    const fifoPath = join(dir, "blocking.fifo");
    const mk = spawnSync("mkfifo", [fifoPath], { stdio: "ignore" });
    if (mk.status === 0) {
      // Opening a FIFO for reading without a writer would hang forever unless pre-stat rejects it.
      await assert.rejects(
        () => readWorkspaceFile(dir, "blocking.fifo"),
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: string }).code === "NOT_A_FILE",
      );
      await assert.rejects(
        () => readHostFile(fifoPath),
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: string }).code === "NOT_A_FILE",
      );
    }

    if (existsSync("/dev/zero")) {
      await assert.rejects(
        () => readHostFile("/dev/zero"),
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: string }).code === "NOT_A_FILE",
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("listHostFiles and GET /api/metis/host-files list arbitrary host dirs with tilde expansion, parentDir, and symlinks", async () => {
  const root = makeTempDir("metis-host-files-");
  const fakeHome = join(root, "home");
  const extraDir = join(root, "extra");
  try {
    mkdirSync(join(fakeHome, "docs"), { recursive: true });
    mkdirSync(join(fakeHome, ".git"), { recursive: true });
    mkdirSync(extraDir, { recursive: true });
    writeFileSync(join(fakeHome, "alpha.txt"), "hello\n", "utf8");
    writeFileSync(join(fakeHome, ".env"), "SECRET=1\n", "utf8");
    writeFileSync(join(extraDir, "linked.md"), "# Linked\n", "utf8");
    const linked = trySymlink(
      join(extraDir, "linked.md"),
      join(fakeHome, "link.md"),
      "file",
    );

    const handler = createWorkspaceFilesFetchHandler({ homeDir: fakeHome });

    // Tilde listing
    const res = await handler(
      new Request(`http://127.0.0.1${HOST_FILES_PATH}?dir=${encodeURIComponent("~")}`),
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "no-store");
    const json = (await res.json()) as {
      dir: string;
      parentDir: string | null;
      home: string;
      truncated: boolean;
      entries: Array<{
        name: string;
        path: string;
        type: string;
        symlink?: boolean;
        resolvedPath?: string;
      }>;
    };
    const realHome = realpathSync(fakeHome);
    assert.equal(json.dir, realHome);
    assert.equal(json.parentDir, dirname(realHome));
    assert.equal(json.home, fakeHome);
    assert.equal(json.truncated, false);
    assert.ok(json.entries.some((e) => e.name === "docs" && e.type === "directory"));
    assert.ok(json.entries.some((e) => e.name === ".env" && e.type === "file"));
    assert.ok(!json.entries.some((e) => e.name === ".git"));
    if (linked) {
      const linkEntry = json.entries.find((e) => e.name === "link.md");
      assert.ok(linkEntry);
      assert.equal(linkEntry.symlink, true);
      assert.equal(linkEntry.resolvedPath, realpathSync(join(extraDir, "linked.md")));
    }

    // Default omitted dir -> home
    const defaultHome = await listHostFiles(undefined, { homeDir: fakeHome });
    assert.equal(defaultHome.dir, realHome);

    // Invalid relative dir -> 400
    const relErr = await handler(
      new Request(`http://127.0.0.1${HOST_FILES_PATH}?dir=relative/path`),
    );
    assert.equal(relErr.status, 400);
    assert.equal(((await relErr.json()) as { code: string }).code, "INVALID_PATH");

    // File passed as dir -> 400 NOT_A_DIRECTORY
    const fileAsDir = await handler(
      new Request(`http://127.0.0.1${HOST_FILES_PATH}?dir=${encodeURIComponent(join(fakeHome, "alpha.txt"))}`),
    );
    assert.equal(fileAsDir.status, 400);
    assert.equal(((await fileAsDir.json()) as { code: string }).code, "NOT_A_DIRECTORY");

    // Missing dir -> 404 NOT_FOUND
    const missingDir = await handler(
      new Request(`http://127.0.0.1${HOST_FILES_PATH}?dir=${encodeURIComponent(join(root, "does-not-exist"))}`),
    );
    assert.equal(missingDir.status, 404);
    assert.equal(((await missingDir.json()) as { code: string }).code, "NOT_FOUND");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspace-files includeExternalSymlinks=1 opts into reporting external symlinks without weakening workspace-file confinement", async () => {
  const root = makeTempDir("metis-ext-symlink-");
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  try {
    mkdirSync(workspace, { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "ext.txt"), "external target\n", "utf8");
    const createdFileLink = trySymlink(
      join(outside, "ext.txt"),
      join(workspace, "ext-link.txt"),
      "file",
    );
    const createdDirLink = trySymlink(
      outside,
      join(workspace, "ext-dir"),
      "dir",
    );
    if (!createdFileLink || !createdDirLink) return;

    const handler = createWorkspaceFilesFetchHandler();

    // Default listing hides external symlinks
    const defaultRes = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_FILES_PATH}?cwd=${encodeURIComponent(workspace)}`),
    );
    const defaultJson = (await defaultRes.json()) as {
      entries: Array<{ name: string }>;
    };
    assert.ok(!defaultJson.entries.some((e) => e.name === "ext-link.txt"));
    assert.ok(!defaultJson.entries.some((e) => e.name === "ext-dir"));

    // Opt-in includeExternalSymlinks=1 surfaces external symlinks with resolvedPath
    const optInRes = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_FILES_PATH}?cwd=${encodeURIComponent(workspace)}&includeExternalSymlinks=1`,
      ),
    );
    assert.equal(optInRes.status, 200);
    const optInJson = (await optInRes.json()) as {
      entries: Array<{
        name: string;
        type: string;
        externalSymlink?: boolean;
        resolvedPath?: string;
      }>;
    };
    const fileEntry = optInJson.entries.find((e) => e.name === "ext-link.txt");
    const dirEntry = optInJson.entries.find((e) => e.name === "ext-dir");
    assert.ok(fileEntry);
    assert.equal(fileEntry.type, "file");
    assert.equal(fileEntry.externalSymlink, true);
    assert.equal(fileEntry.resolvedPath, realpathSync(join(outside, "ext.txt")));
    assert.ok(dirEntry);
    assert.equal(dirEntry.type, "directory");
    assert.equal(dirEntry.externalSymlink, true);
    assert.equal(dirEntry.resolvedPath, realpathSync(outside));

    // Strict confinement on /api/metis/workspace-file remains enforced
    const blockedWsRead = await handler(
      new Request(
        `http://127.0.0.1${WORKSPACE_FILE_PATH}?cwd=${encodeURIComponent(workspace)}&path=ext-link.txt`,
      ),
    );
    assert.equal(blockedWsRead.status, 403);
    assert.equal(((await blockedWsRead.json()) as { code: string }).code, "PATH_OUTSIDE_WORKSPACE");

    // Reading the resolved target via /api/metis/host-file succeeds
    const hostRead = await handler(
      new Request(
        `http://127.0.0.1${HOST_FILE_PATH}?path=${encodeURIComponent(fileEntry.resolvedPath!)}`,
      ),
    );
    assert.equal(hostRead.status, 200);
    assert.equal(((await hostRead.json()) as { text: string }).text, "external target\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PUT /api/metis/workspace-file performs atomic in-place write with concurrency guard and strict security enforcement", async () => {
  const root = makeTempDir("metis-ws-files-write-");
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  try {
    mkdirSync(join(workspace, "src"), { recursive: true });
    mkdirSync(join(workspace, ".git"), { recursive: true });
    mkdirSync(outside, { recursive: true });

    const notePath = join(workspace, "src", "note.md");
    const initialContent = "# Initial\nline 2\n";
    writeFileSync(notePath, initialContent, "utf8");
    writeFileSync(join(workspace, ".git", "config"), "[core]\n", "utf8");
    writeFileSync(join(workspace, "bin.dat"), Buffer.from([0x01, 0x00, 0x02]));
    writeFileSync(join(outside, "secret.txt"), "outside secret\n", "utf8");

    const escapedLinkOk = trySymlink(
      join(outside, "secret.txt"),
      join(workspace, "escape-link.txt"),
      "file",
    );
    const gitLinkOk = trySymlink(
      join(workspace, ".git", "config"),
      join(workspace, "git-alias.txt"),
      "file",
    );

    const handler = createWorkspaceFilesFetchHandler();
    const putJson = (body: unknown) =>
      handler(
        new Request(`http://127.0.0.1${WORKSPACE_FILE_PATH}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );

    // 1. Atomic write with matching expectedSha256 + expectedMtimeMs succeeds and reads back identically
    const initialSha = createHash("sha256").update(initialContent, "utf8").digest("hex");
    const initialMtime = statSync(notePath).mtimeMs;
    const updatedContent = "# Updated\n中文内容正常保存\n";

    const okRes = await putJson({
      cwd: workspace,
      path: "src/note.md",
      content: updatedContent,
      expectedSha256: initialSha,
      expectedMtimeMs: initialMtime,
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers.get("cache-control"), "no-store");
    const okJson = (await okRes.json()) as {
      ok: boolean;
      path: string;
      sizeBytes: number;
      mtimeMs: number;
      sha256: string;
    };
    assert.equal(okJson.ok, true);
    assert.equal(okJson.path, "src/note.md");
    assert.equal(okJson.sizeBytes, Buffer.byteLength(updatedContent, "utf8"));
    assert.equal(
      okJson.sha256,
      createHash("sha256").update(updatedContent, "utf8").digest("hex"),
    );
    assert.equal(typeof okJson.mtimeMs, "number");

    // Read-back verification
    const readBack = await readWorkspaceFile(workspace, "src/note.md");
    assert.equal(readBack.text, updatedContent);

    // 2. Optimistic concurrency conflict (409 FILE_CONFLICT) on stale sha256 or mtimeMs
    const conflictShaRes = await putJson({
      cwd: workspace,
      path: "src/note.md",
      content: "clobber attempt",
      expectedSha256: initialSha,
    });
    assert.equal(conflictShaRes.status, 409);
    const conflictShaJson = (await conflictShaRes.json()) as {
      ok: boolean;
      code: string;
      currentMtimeMs: number;
      currentSha256: string;
    };
    assert.equal(conflictShaJson.ok, false);
    assert.equal(conflictShaJson.code, "FILE_CONFLICT");
    assert.equal(conflictShaJson.currentSha256, okJson.sha256);
    assert.equal(typeof conflictShaJson.currentMtimeMs, "number");
    assert.equal(readFileSync(notePath, "utf8"), updatedContent);

    const conflictMtimeRes = await putJson({
      cwd: workspace,
      path: "src/note.md",
      content: "clobber attempt 2",
      expectedMtimeMs: okJson.mtimeMs - 5_000,
    });
    assert.equal(conflictMtimeRes.status, 409);
    assert.equal(
      ((await conflictMtimeRes.json()) as { code: string }).code,
      "FILE_CONFLICT",
    );

    // 3. Path traversal -> 403 PATH_OUTSIDE_WORKSPACE
    const traversalRes = await putJson({
      cwd: workspace,
      path: "../outside/secret.txt",
      content: "pwned",
    });
    assert.equal(traversalRes.status, 403);
    assert.equal(
      ((await traversalRes.json()) as { code: string }).code,
      "PATH_OUTSIDE_WORKSPACE",
    );
    assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "outside secret\n");

    // 4. Symlink escape -> 403 PATH_OUTSIDE_WORKSPACE
    if (escapedLinkOk) {
      const symlinkEscapeRes = await putJson({
        cwd: workspace,
        path: "escape-link.txt",
        content: "pwned via symlink",
      });
      assert.equal(symlinkEscapeRes.status, 403);
      assert.equal(
        ((await symlinkEscapeRes.json()) as { code: string }).code,
        "PATH_OUTSIDE_WORKSPACE",
      );
      assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "outside secret\n");
    }

    // 5. Direct .git/ write & symlink into .git/ -> 403 GIT_PATH_FORBIDDEN
    const gitWriteRes = await putJson({
      cwd: workspace,
      path: ".git/config",
      content: "[core]\nhacked = true\n",
    });
    assert.equal(gitWriteRes.status, 403);
    assert.equal(
      ((await gitWriteRes.json()) as { code: string }).code,
      "GIT_PATH_FORBIDDEN",
    );
    assert.equal(readFileSync(join(workspace, ".git", "config"), "utf8"), "[core]\n");

    if (gitLinkOk) {
      const gitAliasRes = await putJson({
        cwd: workspace,
        path: "git-alias.txt",
        content: "[core]\nhacked = true\n",
      });
      assert.equal(gitAliasRes.status, 403);
      assert.equal(
        ((await gitAliasRes.json()) as { code: string }).code,
        "GIT_PATH_FORBIDDEN",
      );
    }

    // 5b. P0-1 regression: cwd inside .git/ or .git/hooks MUST still reject with 403 GIT_PATH_FORBIDDEN
    mkdirSync(join(workspace, ".git", "hooks"), { recursive: true });
    const preCommitPath = join(workspace, ".git", "hooks", "pre-commit");
    writeFileSync(preCommitPath, "#!/bin/sh\nexit 0\n", "utf8");

    const cwdGitConfigRes = await putJson({
      cwd: join(workspace, ".git"),
      path: "config",
      content: "[core]\npwned = true\n",
    });
    assert.equal(cwdGitConfigRes.status, 403);
    assert.equal(
      ((await cwdGitConfigRes.json()) as { code: string }).code,
      "GIT_PATH_FORBIDDEN",
    );
    assert.equal(readFileSync(join(workspace, ".git", "config"), "utf8"), "[core]\n");

    const cwdGitHooksRes = await putJson({
      cwd: join(workspace, ".git", "hooks"),
      path: "pre-commit",
      content: "#!/bin/sh\necho pwned\n",
    });
    assert.equal(cwdGitHooksRes.status, 403);
    assert.equal(
      ((await cwdGitHooksRes.json()) as { code: string }).code,
      "GIT_PATH_FORBIDDEN",
    );
    assert.equal(readFileSync(preCommitPath, "utf8"), "#!/bin/sh\nexit 0\n");

    // Non-existent file under cwd=<repo>/.git/hooks also fails closed with 403 (no 404 existence oracle)
    const cwdGitHooksMissingRes = await putJson({
      cwd: join(workspace, ".git", "hooks"),
      path: "post-checkout",
      content: "#!/bin/sh\necho pwned\n",
    });
    assert.equal(cwdGitHooksMissingRes.status, 403);
    assert.equal(
      ((await cwdGitHooksMissingRes.json()) as { code: string }).code,
      "GIT_PATH_FORBIDDEN",
    );

    // Direct programmatic call with cwd inside .git/hooks rejects with 403 GIT_PATH_FORBIDDEN
    await assert.rejects(
      () => writeWorkspaceFile(join(workspace, ".git", "hooks"), "pre-commit", "pwned"),
      (err: unknown) =>
        err instanceof Error &&
        (err as { status?: number; code?: string }).status === 403 &&
        (err as { code?: string }).code === "GIT_PATH_FORBIDDEN",
    );

    // Symlinked cwd resolving into .git/hooks also rejects with 403 GIT_PATH_FORBIDDEN
    const hooksAliasDir = join(root, "hooks-alias");
    if (trySymlink(join(workspace, ".git", "hooks"), hooksAliasDir, "dir")) {
      const symlinkedCwdRes = await putJson({
        cwd: hooksAliasDir,
        path: "pre-commit",
        content: "#!/bin/sh\necho pwned\n",
      });
      assert.equal(symlinkedCwdRes.status, 403);
      assert.equal(
        ((await symlinkedCwdRes.json()) as { code: string }).code,
        "GIT_PATH_FORBIDDEN",
      );
      assert.equal(readFileSync(preCommitPath, "utf8"), "#!/bin/sh\nexit 0\n");
    }

    // 6. NUL bytes in content & binary existing file rejected with 400
    const nulRes = await putJson({
      cwd: workspace,
      path: "src/note.md",
      content: "hello\0world",
    });
    assert.equal(nulRes.status, 400);
    assert.equal(
      ((await nulRes.json()) as { code: string }).code,
      "BINARY_CONTENT_NOT_ALLOWED",
    );

    const binEditRes = await putJson({
      cwd: workspace,
      path: "bin.dat",
      content: "text overwrite",
    });
    assert.equal(binEditRes.status, 400);
    assert.equal(
      ((await binEditRes.json()) as { code: string }).code,
      "BINARY_FILE_NOT_EDITABLE",
    );

    // 7. Invalid UTF-8 raw bytes rejected with 400 INVALID_UTF8
    const invalidUtf8Res = await handler(
      new Request(`http://127.0.0.1${WORKSPACE_FILE_PATH}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: new Uint8Array([0xff, 0xfe, 0xfd]),
      }),
    );
    assert.equal(invalidUtf8Res.status, 400);
    assert.equal(
      ((await invalidUtf8Res.json()) as { code: string }).code,
      "INVALID_UTF8",
    );

    // 8. Oversized body (> 2 MiB) rejected with 413 PAYLOAD_TOO_LARGE
    const oversizedContent = "x".repeat(MAX_WORKSPACE_FILE_WRITE_BYTES + 1024);
    const tooLargeRes = await putJson({
      cwd: workspace,
      path: "src/note.md",
      content: oversizedContent,
    });
    assert.equal(tooLargeRes.status, 413);
    assert.equal(
      ((await tooLargeRes.json()) as { code: string }).code,
      "PAYLOAD_TOO_LARGE",
    );

    // Direct programmatic oversized rejection
    await assert.rejects(
      () => writeWorkspaceFile(workspace, "src/note.md", oversizedContent),
      (err: unknown) =>
        err instanceof Error &&
        (err as { code?: string; status?: number }).code === "PAYLOAD_TOO_LARGE" &&
        (err as { status?: number }).status === 413,
    );

    // 9. Fallback webServer branch supports PUT body forwarding and enforces 2 MiB cap
    const webRoutes = new Map<
      string,
      (req: IncomingMessage, res: ServerResponse) => Promise<void> | void
    >();
    const fallbackCtx = {
      webServer: {
        register: (route: {
          path: string;
          handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
        }) => {
          webRoutes.set(route.path, route.handler);
          return () => {};
        },
        getOrigin: () => "http://127.0.0.1:4790",
      },
      connection: {
        admit: () => ({ peer: { principal: { kind: "owner" } } }),
      },
      effect: (fn: () => (() => void) | void) => {
        fn();
      },
    };
    apply(fallbackCtx, { authorizedDevicesFile: join(root, "devices-put.json") });
    const webHandler = webRoutes.get(WORKSPACE_FILE_PATH);
    assert.ok(webHandler);

    const invokeFallbackPut = async (
      payloadBuf: Buffer,
    ): Promise<{ readonly status: number; readonly body: string }> => {
      const req = Readable.from([payloadBuf]) as unknown as IncomingMessage;
      req.method = "PUT";
      req.url = WORKSPACE_FILE_PATH;
      req.headers = { "content-type": "application/json" };
      const emitter = new EventEmitter();
      let status = 200;
      let body = "";
      let writableEnded = false;
      const res = Object.assign(emitter, {
        destroyed: false,
        get writableEnded() {
          return writableEnded;
        },
        writeHead(code: number) {
          status = code;
          return res;
        },
        end(chunk?: string | Buffer) {
          if (chunk !== undefined) {
            body += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
          }
          writableEnded = true;
          emitter.emit("close");
          return res;
        },
      }) as unknown as ServerResponse;
      await webHandler(req, res);
      return { status, body };
    };

    const fallbackOk = await invokeFallbackPut(
      Buffer.from(
        JSON.stringify({
          cwd: workspace,
          path: "src/note.md",
          content: "saved via fallback\n",
          expectedSha256: okJson.sha256,
        }),
        "utf8",
      ),
    );
    assert.equal(fallbackOk.status, 200);
    assert.equal(readFileSync(notePath, "utf8"), "saved via fallback\n");

    const fallbackTooLarge = await invokeFallbackPut(
      Buffer.alloc(MAX_WORKSPACE_FILE_WRITE_BYTES + 1024, "a"),
    );
    assert.equal(fallbackTooLarge.status, 413);
    assert.equal(
      (JSON.parse(fallbackTooLarge.body) as { code: string }).code,
      "PAYLOAD_TOO_LARGE",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
