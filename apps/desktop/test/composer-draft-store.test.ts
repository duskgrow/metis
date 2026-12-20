import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import { safeRemoveTree } from "../../../scripts/safe-rm.mjs";
import {
  COMPOSER_DRAFT_SCHEMA_VERSION,
  ComposerDraftStore,
  composerDraftKeyHash,
  type ComposerDraftAttachment,
  type DiffCommentDraft,
} from "../dist/composer-draft-store.js";
import {
  DesktopConfigStore,
  METIS_IPC_CHANNELS,
  buildDesktopNodeList,
  registerNativeIpc,
  type DesktopSnapshot as MainDesktopSnapshot,
  type NativeIpcMain,
} from "../dist/main.js";
import type { SessionItem } from "../renderer/bridge/types.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      specifier.endsWith(".css") &&
      context.parentURL?.includes("/renderer/")
    ) {
      return {
        url: "data:text/javascript,export default {};",
        shortCircuit: true,
      };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.[a-z]+$/i.test(specifier) &&
      context.parentURL?.includes("/renderer/")
    ) {
      for (const ext of [".ts", ".tsx"]) {
        const candidate = new URL(`${specifier}${ext}`, context.parentURL);
        if (existsSync(fileURLToPath(candidate))) {
          return {
            url: pathToFileURL(fileURLToPath(candidate)).href,
            shortCircuit: true,
          };
        }
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith("file:") && url.endsWith(".tsx")) {
      const filePath = fileURLToPath(url);
      const source = readFileSync(filePath, "utf8");
      const compiled = ts.transpileModule(source, {
        fileName: filePath,
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ES2022,
          jsx: ts.JsxEmit.ReactJSX,
          esModuleInterop: true,
        },
      });
      return {
        format: "module",
        source: compiled.outputText,
        shortCircuit: true,
      };
    }
    return nextLoad(url, context);
  },
});

const {
  NEW_SESSION_DRAFT_KEY,
  composerDrafts,
  createComposerDraftManager,
  resolveComposerDraftHostId,
  resolveComposerDraftKey,
} = await import("../renderer/bridge/composer-drafts.ts");
const { FloatingComposer } = await import(
  "../renderer/components/FloatingComposer.tsx"
);
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");

function makeSampleImageBase64(seed = "metis-png-sample-bytes"): string {
  return Buffer.from(`PNGDATA:${seed}`, "utf8").toString("base64");
}

function makeFakeTimerDriver() {
  let nextId = 1;
  const pending = new Map<number, { delayMs: number; fn: () => void }>();
  const cancelled: number[] = [];
  return {
    pending,
    cancelled,
    schedule(fn: () => void, delayMs: number): number {
      const id = nextId++;
      pending.set(id, { delayMs, fn });
      return id;
    },
    cancel(handle: unknown): void {
      if (pending.delete(handle as number)) cancelled.push(handle as number);
    },
    runAll(): number {
      let ran = 0;
      while (pending.size > 0) {
        const first = pending.entries().next();
        if (first.done) break;
        pending.delete(first.value[0]);
        first.value[1].fn();
        ran += 1;
      }
      return ran;
    },
  };
}

function createFakeIpcMain() {
  const handlers = new Map<
    string,
    (_event: unknown, ...args: unknown[]) => unknown
  >();
  const ipcMain: NativeIpcMain = {
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
  };
  const invoke = async <T = unknown>(
    channel: string,
    payload?: unknown,
  ): Promise<T> => {
    const fn = handlers.get(channel);
    assert.ok(fn, `expected IPC handler for ${channel}`);
    return (await fn({}, payload)) as T;
  };
  return { ipcMain, invoke };
}

function createMemoryStorage() {
  const map = new Map<string, string>();
  return {
    map,
    get length() {
      return map.size;
    },
    key(index: number): string | null {
      return [...map.keys()][index] ?? null;
    },
    getItem(k: string): string | null {
      return map.get(k) ?? null;
    },
    setItem(k: string, v: string): void {
      map.set(k, v);
    },
    removeItem(k: string): void {
      map.delete(k);
    },
  };
}

function makeSession(id: string, patch: Partial<SessionItem> = {}): SessionItem {
  return {
    id,
    title: `Session ${id}`,
    hostId: "local",
    hostName: "本机",
    isRemote: false,
    project: "metis",
    cwd: "/repo/metis",
    branch: "main",
    status: "idle",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    telemetry: {
      hostName: "本机",
      branch: "main",
      mcpConnected: 0,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: "",
    },
    ...patch,
  };
}

test("1. ComposerDraftStore: round-trip text + base64 image/file attachments + diff comments with blob externalization under METIS_HOME/drafts", async () => {
  const metisHome = mkdtempSync(join(tmpdir(), "metis-drafts-roundtrip-"));
  try {
    let clock = 100_000;
    const store = new ComposerDraftStore({
      metisHome,
      now: () => clock,
    });

    // ADR 0006: strictly under <METIS_HOME>/drafts
    assert.equal(store.rootDir, join(metisHome, "drafts"));
    assert.equal(store.blobRootDir, join(metisHome, "drafts", "blobs"));

    // Traversal-proof hashed path
    const maliciousHost = "../../etc/passwd";
    const maliciousKey = "../../../secret\\key";
    const draftPath = store.filePathFor(maliciousHost, maliciousKey);
    assert.ok(
      resolve(draftPath).startsWith(resolve(store.rootDir) + "/"),
      "draft file path must stay strictly inside drafts root",
    );
    assert.match(
      draftPath,
      new RegExp(`${composerDraftKeyHash(maliciousHost, maliciousKey)}\\.json$`),
    );

    const imgBase64 = makeSampleImageBase64("screenshot-1");
    const imgPreviewUrl = `data:image/png;base64,${imgBase64}`;
    const fileBase64 = Buffer.from("console.log('hello metis');\n", "utf8").toString(
      "base64",
    );
    const dataUrlOnlyBase64 = makeSampleImageBase64("data-url-only");

    const attachments: ComposerDraftAttachment[] = [
      {
        id: "img-1",
        kind: "image",
        label: "shot.png",
        fileName: "shot.png",
        mediaType: "image/png",
        dataBase64: imgBase64,
        previewUrl: imgPreviewUrl,
        bytes: Buffer.from(imgBase64, "base64").length,
        width: 320,
        height: 200,
      },
      {
        id: "img-2",
        kind: "image",
        label: "inline.webp",
        fileName: "inline.webp",
        dataUrl: `data:image/webp;base64,${dataUrlOnlyBase64}`,
      },
      {
        id: "ufile-1",
        kind: "uploaded_file",
        label: "notes.txt",
        fileName: "notes.txt",
        mediaType: "text/plain",
        dataBase64: fileBase64,
        bytes: Buffer.from(fileBase64, "base64").length,
      },
      {
        id: "quote-1",
        kind: "quote",
        label: '助手 · "hello"',
        content: "hello world",
        sourceMessageId: "m-1",
        sourceRole: "assistant",
        sourceTurnIndex: 1,
      },
    ];

    const comments: DiffCommentDraft[] = [
      {
        id: "cmt-1",
        filePath: "apps/desktop/src/native-ipc.ts",
        line: 42,
        endLine: 48,
        side: "new",
        scope: "working-tree",
        body: "Please double-check this handler",
        codeExcerpt: "const ok = true;",
      },
    ];

    const written = await store.write(maliciousHost, maliciousKey, {
      text: "Check screenshot and diff comment",
      attachments,
      comments,
    });
    assert.equal(written, true);

    // No temp files left behind
    const rootFiles = readdirSync(store.rootDir);
    assert.equal(
      rootFiles.some((f) => f.includes(".tmp.")),
      false,
    );
    const blobFiles = readdirSync(store.blobRootDir);
    assert.equal(blobFiles.length, 3, "three distinct binary attachments should produce 3 blobs");
    assert.ok(blobFiles.some((f) => f.endsWith(".png")));
    assert.ok(blobFiles.some((f) => f.endsWith(".webp")));
    assert.ok(blobFiles.some((f) => f.endsWith(".txt")));

    // Raw JSON must stay tiny (no embedded base64 payload, only blobId)
    const rawJsonText = readFileSync(draftPath, "utf8");
    assert.equal(rawJsonText.includes(imgBase64), false);
    assert.equal(rawJsonText.includes(fileBase64), false);
    assert.equal(rawJsonText.includes(dataUrlOnlyBase64), false);
    const parsedRaw = JSON.parse(rawJsonText) as {
      schemaVersion: number;
      attachments: Array<{ blobId?: string }>;
    };
    assert.equal(parsedRaw.schemaVersion, COMPOSER_DRAFT_SCHEMA_VERSION);
    assert.match(parsedRaw.attachments[0]!.blobId ?? "", /^[0-9a-f]{64}\.png$/);

    // Verify 0600 permissions on POSIX
    if (process.platform !== "win32") {
      assert.equal(statSync(draftPath).mode & 0o777, 0o600);
      for (const bf of blobFiles) {
        assert.equal(statSync(join(store.blobRootDir, bf)).mode & 0o777, 0o600);
      }
    }

    // Rehydrated read returns full text, attachments (with base64 & previewUrl), and comments
    const restored = await store.read(maliciousHost, maliciousKey);
    assert.ok(restored);
    assert.equal(restored.schemaVersion, 1);
    assert.equal(restored.hostId, maliciousHost);
    assert.equal(restored.draftKey, maliciousKey);
    assert.equal(restored.updatedAt, 100_000);
    assert.equal(restored.text, "Check screenshot and diff comment");
    assert.deepEqual(restored.comments, comments);
    assert.equal(restored.attachments.length, 4);
    assert.equal(restored.attachments[0]!.dataBase64, imgBase64);
    assert.equal(restored.attachments[0]!.previewUrl, imgPreviewUrl);
    assert.equal(restored.attachments[1]!.dataBase64, dataUrlOnlyBase64);
    assert.equal(
      restored.attachments[1]!.dataUrl,
      `data:image/webp;base64,${dataUrlOnlyBase64}`,
    );
    assert.equal(restored.attachments[2]!.dataBase64, fileBase64);
    assert.equal(restored.attachments[3]!.content, "hello world");
    assert.equal("blobId" in restored.attachments[0]!, false);
  } finally {
    safeRemoveTree(metisHome);
  }
});

test("2. ComposerDraftStore: blob dedup, empty-draft auto-delete + orphan blob GC, clearHost, and listKeys", async () => {
  const metisHome = mkdtempSync(join(tmpdir(), "metis-drafts-gc-"));
  try {
    let clock = 50_000;
    const store = new ComposerDraftStore({
      metisHome,
      now: () => (clock += 100),
    });

    const sharedImg = makeSampleImageBase64("shared-diagram");
    const uniqueHostAImg = makeSampleImageBase64("host-a-only");
    const uniqueHostBImg = makeSampleImageBase64("host-b-only");

    const makeImgAtt = (id: string, dataBase64: string): ComposerDraftAttachment => ({
      id,
      kind: "image",
      label: `${id}.png`,
      fileName: `${id}.png`,
      mediaType: "image/png",
      dataBase64,
      previewUrl: `data:image/png;base64,${dataBase64}`,
    });

    await store.write("host-a", "s-1", {
      text: "Draft A1",
      attachments: [makeImgAtt("a1-shared", sharedImg), makeImgAtt("a1-uniq", uniqueHostAImg)],
      comments: [],
    });
    await store.write("host-a", "s-2", {
      text: "Draft A2",
      attachments: [makeImgAtt("a2-shared", sharedImg)],
      comments: [],
    });
    await store.write("host-b", "s-1", {
      text: "Draft B1",
      attachments: [makeImgAtt("b1-shared", sharedImg), makeImgAtt("b1-uniq", uniqueHostBImg)],
      comments: [],
    });

    // Blob dedup: 3 drafts sharing `sharedImg` + 2 unique images = 3 blobs total (not 5!)
    assert.equal(readdirSync(store.blobRootDir).length, 3);

    // listKeys all vs filtered by hostId
    const allKeys = await store.listKeys();
    assert.equal(allKeys.length, 3);
    const hostAKeys = await store.listKeys("host-a");
    assert.deepEqual(
      hostAKeys.map((k) => k.draftKey).sort(),
      ["s-1", "s-2"],
    );

    // Empty-draft write auto-deletes entry and GCs orphan blob (`uniqueHostAImg`),
    // while keeping `sharedImg` because `host-a/s-2` and `host-b/s-1` still reference it.
    assert.equal(
      await store.write("host-a", "s-1", {
        text: "   ",
        attachments: [],
        comments: [],
      }),
      true,
    );
    assert.equal(await store.read("host-a", "s-1"), null);
    assert.equal(existsSync(store.filePathFor("host-a", "s-1")), false);
    assert.equal(
      readdirSync(store.blobRootDir).length,
      2,
      "host-a-only blob must be GC'd when host-a/s-1 becomes empty",
    );

    // clearHost("host-a") removes remaining host-a draft, keeps host-b draft & shared blob
    assert.equal(await store.clearHost("host-a"), 1);
    assert.equal(await store.read("host-a", "s-2"), null);
    const b1 = await store.read("host-b", "s-1");
    assert.ok(b1);
    assert.equal(b1.attachments[0]!.dataBase64, sharedImg);
    assert.equal(readdirSync(store.blobRootDir).length, 2);

    // Deleting the last draft referencing sharedImg and uniqueHostBImg via a
    // fresh ComposerDraftStore instance (simulating Desktop restart) GCs ALL blobs!
    const restartedStore = new ComposerDraftStore({ metisHome });
    assert.equal((await restartedStore.listKeys()).length, 1);
    assert.equal(await restartedStore.delete("host-b", "s-1"), true);
    assert.equal(readdirSync(restartedStore.blobRootDir).length, 0);
    assert.deepEqual(await restartedStore.listKeys(), []);
  } finally {
    safeRemoveTree(metisHome);
  }
});

test("3. ComposerDraftStore: symlink fail-closed safety & corrupt entry handling", async () => {
  const metisHome = mkdtempSync(join(tmpdir(), "metis-drafts-symlink-"));
  const outsideDir = mkdtempSync(join(tmpdir(), "metis-outside-secret-"));
  try {
    const store = new ComposerDraftStore({ metisHome });
    mkdirSync(store.rootDir, { recursive: true });
    mkdirSync(store.blobRootDir, { recursive: true });

    const secretPath = join(outsideDir, "secret.json");
    const secretContent = JSON.stringify({
      schemaVersion: 1,
      hostId: "host-sym",
      draftKey: "s-sym",
      updatedAt: 1,
      text: "SECRET_SHOULD_NEVER_BE_READ",
      attachments: [],
      comments: [],
    });
    writeFileSync(secretPath, secretContent, "utf8");

    // 1. Symlink at draft JSON path
    const symDraftPath = store.filePathFor("host-sym", "s-sym");
    symlinkSync(secretPath, symDraftPath);

    assert.equal(
      await store.read("host-sym", "s-sym"),
      null,
      "read() must fail closed on symlinked draft JSON",
    );
    assert.equal(
      await store.write("host-sym", "s-sym", {
        text: "overwrite attempt",
        attachments: [],
        comments: [],
      }),
      false,
      "write() must refuse to overwrite symlinked draft JSON",
    );
    assert.equal(
      readFileSync(secretPath, "utf8"),
      secretContent,
      "symlink target must remain completely untouched",
    );
    assert.equal(
      await store.delete("host-sym", "s-sym"),
      false,
      "delete() must refuse to unlink symlink",
    );
    assert.equal(existsSync(secretPath), true);

    // 2. Symlink at blob path
    const imgBase64 = makeSampleImageBase64("real-blob-for-symlink-test");
    assert.equal(
      await store.write("host-a", "s-blob", {
        text: "with image",
        attachments: [
          {
            id: "img-1",
            kind: "image",
            label: "a.png",
            fileName: "a.png",
            mediaType: "image/png",
            dataBase64: imgBase64,
          },
        ],
        comments: [],
      }),
      true,
    );
    const draftJson = JSON.parse(
      readFileSync(store.filePathFor("host-a", "s-blob"), "utf8"),
    ) as { attachments: Array<{ blobId: string }> };
    const blobId = draftJson.attachments[0]!.blobId;
    const blobPath = store.blobPathFor(blobId);
    safeRemoveTree(blobPath);

    const secretBlobTarget = join(outsideDir, "secret-blob.bin");
    writeFileSync(secretBlobTarget, "TOP_SECRET_BLOB", "utf8");
    symlinkSync(secretBlobTarget, blobPath);

    assert.equal(
      await store.read("host-a", "s-blob"),
      null,
      "read() must fail closed when referenced blob is a symlink",
    );
    // Deleting draft must NOT touch symlinked blob target
    await store.delete("host-a", "s-blob");
    assert.equal(readFileSync(secretBlobTarget, "utf8"), "TOP_SECRET_BLOB");

    // 3. Corrupt JSON & wrong schemaVersion are deleted fail-closed
    const corruptPath = store.filePathFor("host-a", "s-corrupt");
    writeFileSync(corruptPath, "{broken", "utf8");
    assert.equal(await store.read("host-a", "s-corrupt"), null);
    assert.equal(existsSync(corruptPath), false);

    const badSchemaPath = store.filePathFor("host-a", "s-v99");
    writeFileSync(
      badSchemaPath,
      JSON.stringify({
        schemaVersion: 99,
        hostId: "host-a",
        draftKey: "s-v99",
        updatedAt: 1,
        text: "old",
        attachments: [],
        comments: [],
      }),
      "utf8",
    );
    assert.equal(await store.read("host-a", "s-v99"), null);
    assert.equal(existsSync(badSchemaPath), false);

    // 4. Symlinked drafts root directory fails closed
    const symHome = mkdtempSync(join(tmpdir(), "metis-drafts-symroot-"));
    try {
      symlinkSync(outsideDir, join(symHome, "drafts"));
      const symStore = new ComposerDraftStore({ metisHome: symHome });
      assert.equal(
        await symStore.write("h", "s", {
          text: "nope",
          attachments: [],
          comments: [],
        }),
        false,
      );
      assert.equal(await symStore.read("h", "s"), null);
    } finally {
      safeRemoveTree(symHome);
    }
  } finally {
    safeRemoveTree(metisHome);
    safeRemoveTree(outsideDir);
  }
});

test("4. ComposerDraftStore: capacity eviction (maxDrafts + maxTotalBytes) and orphan blob cleanup", async () => {
  const metisHome = mkdtempSync(join(tmpdir(), "metis-drafts-evict-"));
  try {
    let clock = 1_000;
    // 1. maxDrafts = 3
    const countStore = new ComposerDraftStore({
      metisHome,
      maxDrafts: 3,
      maxTotalBytes: 5 * 1024 * 1024,
      now: () => (clock += 1_000),
    });

    for (let i = 1; i <= 5; i += 1) {
      const img = makeSampleImageBase64(`count-img-${i}`);
      assert.equal(
        await countStore.write("host-1", `s-${i}`, {
          text: `draft ${i}`,
          attachments: [
            {
              id: `img-${i}`,
              kind: "image",
              label: `${i}.png`,
              fileName: `${i}.png`,
              mediaType: "image/png",
              dataBase64: img,
            },
          ],
          comments: [],
        }),
        true,
      );
    }

    assert.equal(await countStore.read("host-1", "s-1"), null);
    assert.equal(await countStore.read("host-1", "s-2"), null);
    assert.equal((await countStore.read("host-1", "s-3"))?.text, "draft 3");
    assert.equal((await countStore.read("host-1", "s-4"))?.text, "draft 4");
    assert.equal((await countStore.read("host-1", "s-5"))?.text, "draft 5");
    assert.equal(
      readdirSync(countStore.blobRootDir).length,
      3,
      "evicted drafts' orphan blobs must be cleaned up",
    );

    // 2. maxTotalBytes eviction & single oversized draft fail-closed
    const metisHome2 = mkdtempSync(join(tmpdir(), "metis-drafts-bytes-"));
    try {
      let clock2 = 10_000;
      const byteStore = new ComposerDraftStore({
        metisHome: metisHome2,
        maxDrafts: 200,
        maxTotalBytes: 2_200,
        now: () => (clock2 += 1_000),
      });

      const blobA = Buffer.alloc(800, 0x41).toString("base64");
      const blobB = Buffer.alloc(800, 0x42).toString("base64");
      const blobC = Buffer.alloc(800, 0x43).toString("base64");

      assert.equal(
        await byteStore.write("host-1", "b-1", {
          text: "first",
          attachments: [
            {
              id: "i1",
              kind: "image",
              label: "1.png",
              mediaType: "image/png",
              dataBase64: blobA,
            },
          ],
          comments: [],
        }),
        true,
      );
      assert.equal(
        await byteStore.write("host-1", "b-2", {
          text: "second",
          attachments: [
            {
              id: "i2",
              kind: "image",
              label: "2.png",
              mediaType: "image/png",
              dataBase64: blobB,
            },
          ],
          comments: [],
        }),
        true,
      );
      // Writing b-3 pushes total bytes (3 * ~1000 > 2200) over budget -> b-1 evicted
      assert.equal(
        await byteStore.write("host-1", "b-3", {
          text: "third",
          attachments: [
            {
              id: "i3",
              kind: "image",
              label: "3.png",
              mediaType: "image/png",
              dataBase64: blobC,
            },
          ],
          comments: [],
        }),
        true,
      );

      assert.equal(await byteStore.read("host-1", "b-1"), null);
      assert.equal((await byteStore.read("host-1", "b-2"))?.text, "second");
      assert.equal((await byteStore.read("host-1", "b-3"))?.text, "third");
      assert.equal(readdirSync(byteStore.blobRootDir).length, 2);

      // Oversized single entry (> maxTotalBytes) fails closed and removes stale entry
      const hugeBlob = Buffer.alloc(3_000, 0x44).toString("base64");
      assert.equal(
        await byteStore.write("host-1", "b-3", {
          text: "too big",
          attachments: [
            {
              id: "big",
              kind: "image",
              label: "big.png",
              mediaType: "image/png",
              dataBase64: hugeBlob,
            },
          ],
          comments: [],
        }),
        false,
      );
      assert.equal(await byteStore.read("host-1", "b-3"), null);
    } finally {
      safeRemoveTree(metisHome2);
    }
  } finally {
    safeRemoveTree(metisHome);
  }
});

test("5. Native IPC wires metis:drafts:* channels to ComposerDraftStore and clears drafts on hosts:remove", async () => {
  const metisHome = mkdtempSync(join(tmpdir(), "metis-drafts-ipc-"));
  try {
    const configStore = new DesktopConfigStore(
      join(metisHome, "desktop-config.json"),
    );
    configStore.update({
      directNodes: [{ id: "lab", name: "Lab", url: "http://127.0.0.1:4781" }],
    });
    const draftStore = new ComposerDraftStore({ metisHome });
    const fakeIpc = createFakeIpcMain();
    const getSnapshot = (): MainDesktopSnapshot => {
      const cfg = configStore.loadOrInit();
      return {
        deviceId: cfg.deviceId,
        deviceLabel: cfg.deviceLabel,
        publicKeyPem: cfg.publicKeyPem,
        hubUrl: cfg.hubUrl,
        hubConnected: false,
        nodes: buildDesktopNodeList({
          config: cfg,
          localState: { phase: "stopped" },
          hubNodes: [],
        }),
      };
    };

    const handle = registerNativeIpc({
      ipcMain: fakeIpc.ipcMain,
      configStore,
      composerDraftStore: draftStore,
      getSnapshot,
      refreshNodes: async () => undefined,
    });
    try {
      const writeRes = await fakeIpc.invoke<{
        ok: boolean;
        data?: { written: boolean };
      }>(METIS_IPC_CHANNELS.draftsWrite, {
        hostId: "direct:lab",
        draftKey: "s-lab-1",
        text: "Persisted via IPC",
        attachments: [],
        comments: [
          {
            id: "cmt-1",
            filePath: "src/index.ts",
            line: 10,
            body: "Check null",
          },
        ],
      });
      assert.deepEqual(writeRes, { ok: true, data: { written: true } });

      const readRes = await fakeIpc.invoke<{
        ok: boolean;
        data?: { text: string; comments: DiffCommentDraft[] } | null;
      }>(METIS_IPC_CHANNELS.draftsRead, {
        hostId: "direct:lab",
        draftKey: "s-lab-1",
      });
      assert.equal(readRes.ok, true);
      assert.equal(readRes.data?.text, "Persisted via IPC");
      assert.equal(readRes.data?.comments.length, 1);

      // Invalid requests rejected
      const badRead = await fakeIpc.invoke<{ ok: boolean; code?: string }>(
        METIS_IPC_CHANNELS.draftsRead,
        { hostId: "direct:lab" },
      );
      assert.equal(badRead.ok, false);
      assert.equal(badRead.code, "INVALID_REQUEST");

      // hosts:remove clears drafts for the removed host
      const removeRes = await fakeIpc.invoke<{ ok: boolean }>(
        METIS_IPC_CHANNELS.hostsRemove,
        { nodeId: "direct:lab" },
      );
      assert.equal(removeRes.ok, true);

      const afterRemove = await fakeIpc.invoke<{
        ok: boolean;
        data?: unknown;
      }>(METIS_IPC_CHANNELS.draftsRead, {
        hostId: "direct:lab",
        draftKey: "s-lab-1",
      });
      assert.deepEqual(afterRemove, { ok: true, data: null });

      // Explicit delete & clearHost channels work too
      await fakeIpc.invoke(METIS_IPC_CHANNELS.draftsWrite, {
        hostId: "local-private",
        draftKey: "s-local-1",
        text: "Local draft",
        attachments: [],
        comments: [],
      });
      const delRes = await fakeIpc.invoke<{
        ok: boolean;
        data?: { deleted: boolean };
      }>(METIS_IPC_CHANNELS.draftsDelete, {
        hostId: "local-private",
        draftKey: "s-local-1",
      });
      assert.deepEqual(delRes, { ok: true, data: { deleted: true } });
    } finally {
      handle.dispose();
    }
  } finally {
    safeRemoveTree(metisHome);
  }
});

test("6. Renderer ComposerDraftManager: IME-safe debounced autosave, flush, partial merge, send delete, and localStorage fallback", async () => {
  const metisHome = mkdtempSync(join(tmpdir(), "metis-drafts-renderer-"));
  try {
    const diskStore = new ComposerDraftStore({ metisHome });
    const timers = makeFakeTimerDriver();
    let ipcWrites = 0;
    let ipcDeletes = 0;

    const ipcApi = {
      async read(req: { hostId: string; draftKey: string }) {
        const entry = await diskStore.read(req.hostId, req.draftKey);
        return { ok: true, data: entry };
      },
      async write(req: {
        hostId: string;
        draftKey: string;
        text: string;
        attachments: readonly ComposerDraftAttachment[];
        comments: readonly DiffCommentDraft[];
        updatedAt?: number;
      }) {
        ipcWrites += 1;
        const written = await diskStore.write(req.hostId, req.draftKey, req);
        return { ok: true, data: { written } };
      },
      async delete(req: { hostId: string; draftKey: string }) {
        ipcDeletes += 1;
        const deleted = await diskStore.delete(req.hostId, req.draftKey);
        return { ok: true, data: { deleted } };
      },
      async clearHost(req: { hostId: string }) {
        const cleared = await diskStore.clearHost(req.hostId);
        return { ok: true, data: { cleared } };
      },
    };

    assert.equal(resolveComposerDraftKey(undefined), NEW_SESSION_DRAFT_KEY);
    assert.equal(resolveComposerDraftKey(""), NEW_SESSION_DRAFT_KEY);
    assert.equal(resolveComposerDraftHostId(""), "local");

    const mgr = createComposerDraftManager({
      ipc: ipcApi,
      debounceMs: 300,
      schedule: timers.schedule,
      cancel: timers.cancel,
      attachLifecycleListeners: false,
    });

    // IME composition updates memory synchronously WITHOUT scheduling disk write
    mgr.setComposerPart(
      "local",
      "s-1",
      { text: "ni", attachments: [] },
      { isComposing: true },
    );
    assert.equal(mgr.getSync("local", "s-1")?.text, "ni");
    assert.equal(timers.pending.size, 0, "no debounce timer during IME composition");
    assert.equal(ipcWrites, 0);

    // Composition ends -> schedules 300ms debounce timer
    mgr.setComposerPart(
      "local",
      "s-1",
      { text: "你好", attachments: [] },
      { isComposing: false },
    );
    assert.equal(timers.pending.size, 1);
    assert.equal(timers.pending.values().next().value?.delayMs, 300);

    // Adding diff comments merges with text without clobbering it!
    mgr.setCommentsPart("local", "s-1", [
      { id: "cmt-1", filePath: "a.ts", line: 5, body: "fix typo" },
    ]);
    assert.equal(mgr.getSync("local", "s-1")?.text, "你好");
    assert.equal(mgr.getSync("local", "s-1")?.comments.length, 1);

    // Fire debounced write -> persisted to disk
    timers.runAll();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(ipcWrites, 1);

    // Simulate Desktop restart: brand new manager hydrates from disk via async load()
    const restartedMgr = createComposerDraftManager({
      ipc: ipcApi,
      debounceMs: 300,
      schedule: timers.schedule,
      cancel: timers.cancel,
      attachLifecycleListeners: false,
    });
    assert.equal(restartedMgr.getSync("local", "s-1"), null);
    const hydrated = await restartedMgr.load("local", "s-1");
    assert.equal(hydrated?.text, "你好");
    assert.equal(hydrated?.comments[0]?.body, "fix typo");

    // Clean deletion on send wipes memory and disk
    await restartedMgr.delete("local", "s-1");
    assert.equal(restartedMgr.getSync("local", "s-1"), null);
    assert.equal(await diskStore.read("local", "s-1"), null);
    assert.ok(ipcDeletes >= 1);

    // localStorage fallback mode when Electron IPC is absent
    const fakeStorage = createMemoryStorage();
    const browserMgr = createComposerDraftManager({
      ipc: null,
      storage: fakeStorage,
      debounceMs: 0,
      attachLifecycleListeners: false,
    });
    browserMgr.setDraft("local", "s-browser", {
      text: "Browser fallback draft",
      attachments: [],
      comments: [{ id: "cmt-2", filePath: "b.ts", line: 12, body: "note" }],
    });
    assert.equal(fakeStorage.length, 1);

    // Fresh browser manager restores synchronously from localStorage
    const browserReloaded = createComposerDraftManager({
      ipc: null,
      storage: fakeStorage,
      debounceMs: 0,
      attachLifecycleListeners: false,
    });
    const syncRestored = browserReloaded.getSync("local", "s-browser");
    assert.equal(syncRestored?.text, "Browser fallback draft");
    assert.equal(syncRestored?.comments[0]?.body, "note");
  } finally {
    safeRemoveTree(metisHome);
  }
});

test("7. FloatingComposer synchronously restores cached draft on remount (BottomDock unmount resilience) and ConversationPane wires has-scroll-below", () => {
  composerDrafts.reset();
  try {
    const session = makeSession("s-dock-resilience", { hostId: "local" });
    const imgBase64 = makeSampleImageBase64("dock-img");

    // Simulate unsent draft already buffered in composerDrafts when BottomDock unmounts FloatingComposer
    composerDrafts.setComposerPart(
      "local",
      "s-dock-resilience",
      {
        text: "Keep me across BottomDock approval!",
        attachments: [
          {
            id: "img-dock-1",
            kind: "image",
            label: "capture.png",
            fileName: "capture.png",
            mediaType: "image/png",
            dataBase64: imgBase64,
            previewUrl: `data:image/png;base64,${imgBase64}`,
          },
        ],
      },
      { isComposing: true },
    );

    const html = renderToStaticMarkup(
      React.createElement(
        KeyboardProvider,
        null,
        React.createElement(FloatingComposer, {
          session,
          disabled: false,
          onSend: () => undefined,
          onStop: () => undefined,
        }),
      ),
    );
    assert.ok(
      html.includes("Keep me across BottomDock approval!"),
      "FloatingComposer must synchronously restore text from composerDrafts on remount",
    );
    assert.ok(
      html.includes('data-testid="composer-inline-node-image"') &&
        html.includes(`data:image/png;base64,${imgBase64}`),
      "FloatingComposer must synchronously restore inline image nodes on remount",
    );

    // Verify ConversationPane wires `has-scroll-below` on `.composer-dock-wrap`
    const paneSrc = readFileSync(
      new URL("../renderer/components/ConversationPane.tsx", import.meta.url),
      "utf8",
    );
    assert.ok(
      paneSrc.includes("has-scroll-below") &&
        paneSrc.includes("composer-dock-wrap"),
      "ConversationPane must toggle has-scroll-below on .composer-dock-wrap",
    );
  } finally {
    composerDrafts.reset();
  }
});

test("8. ComposerDraftStore: round-trip inlineNodes with base64 image externalization, dedup, ref-counted blob GC, and cap enforcement", async () => {
  const metisHome = mkdtempSync(join(tmpdir(), "metis-inline-draft-"));
  try {
    let now = 1_750_000_000_000;
    const store = new ComposerDraftStore({
      metisHome,
      now: () => now,
      maxDrafts: 16,
      maxTotalBytes: 256 * 1024,
    });

    const imgBase64 = makeSampleImageBase64("inline-cm6-image-payload");
    const rawBuffer =
      "请看这张截图 \uE000metis:img_1\uE001 以及 \uE000metis:paste_1\uE001 和 \uE000metis:fref_1\uE001";
    const inlineNodes = {
      img_1: {
        id: "img_1",
        kind: "image" as const,
        name: "inline-shot.png",
        mimeType: "image/png",
        dataBase64: imgBase64,
        previewUrl: `data:image/png;base64,${imgBase64}`,
        sizeBytes: Buffer.from(imgBase64, "base64").length,
        width: 640,
        height: 480,
      },
      paste_1: {
        id: "paste_1",
        kind: "pasted_text" as const,
        label: "粘贴片段 · 8 行",
        text: "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8",
        lineCount: 8,
      },
      fref_1: {
        id: "fref_1",
        kind: "file_ref" as const,
        path: "src/app.ts",
        label: "src/app.ts:10-20",
        startLine: 10,
        endLine: 20,
      },
    };

    const written = await store.write("local", "sess-inline-1", {
      text: rawBuffer,
      attachments: [],
      comments: [],
      inlineNodes,
    });
    assert.equal(written, true);

    // Raw on-disk JSON must strip inline base64/previewUrl and point to content-addressed blobId
    const draftPath = join(
      store.rootDir,
      `${composerDraftKeyHash("local", "sess-inline-1")}.json`,
    );
    const rawDisk = JSON.parse(readFileSync(draftPath, "utf8")) as {
      schemaVersion: number;
      inlineNodes?: Record<string, Record<string, unknown>>;
    };
    assert.equal(rawDisk.schemaVersion, COMPOSER_DRAFT_SCHEMA_VERSION);
    const persistedImg = rawDisk.inlineNodes?.img_1;
    assert.ok(persistedImg, "persisted inline image node must exist");
    assert.equal(
      typeof persistedImg.blobId,
      "string",
      "inline image base64 must be externalized to blobId",
    );
    assert.equal(persistedImg.dataBase64, undefined);
    assert.equal(persistedImg.previewUrl, undefined);

    const blobsDir = store.blobRootDir;
    const blobs = readdirSync(blobsDir);
    assert.equal(blobs.length, 1, "exactly one blob file must be created");
    if (process.platform !== "win32") {
      assert.equal(statSync(join(blobsDir, blobs[0]!)).mode & 0o777, 0o600);
    }

    // Read rehydrates exact rawBuffer (with PUA sentinels) and inline image base64 + previewUrl
    const loaded = await store.read("local", "sess-inline-1");
    assert.ok(loaded);
    assert.equal(loaded.text, rawBuffer);
    assert.ok(loaded.inlineNodes);
    const loadedImg = loaded.inlineNodes.img_1;
    assert.ok(loadedImg && loadedImg.kind === "image");
    assert.equal(loadedImg.dataBase64, imgBase64);
    assert.equal(loadedImg.previewUrl, `data:image/png;base64,${imgBase64}`);
    assert.equal(loadedImg.width, 640);
    assert.equal(loadedImg.height, 480);
    assert.deepEqual(loaded.inlineNodes.paste_1, inlineNodes.paste_1);
    assert.deepEqual(loaded.inlineNodes.fref_1, inlineNodes.fref_1);

    // Write second draft sharing the identical inline image -> blob deduplicated & ref-counted
    now += 1000;
    await store.write("local", "sess-inline-2", {
      text: "\uE000metis:img_shared\uE001",
      attachments: [],
      comments: [],
      inlineNodes: {
        img_shared: {
          ...inlineNodes.img_1,
          id: "img_shared",
        },
      },
    });
    assert.equal(
      readdirSync(blobsDir).length,
      1,
      "identical inline images across drafts must share one deduplicated blob",
    );

    // Deleting first draft keeps the shared blob alive for second draft
    await store.delete("local", "sess-inline-1");
    assert.equal(readdirSync(blobsDir).length, 1);
    const stillLoaded = await store.read("local", "sess-inline-2");
    assert.ok(stillLoaded?.inlineNodes?.img_shared);
    assert.equal(
      stillLoaded.inlineNodes.img_shared.kind === "image"
        ? stillLoaded.inlineNodes.img_shared.dataBase64
        : undefined,
      imgBase64,
    );

    // Deleting second draft GC's the now-unreferenced inline image blob
    await store.delete("local", "sess-inline-2");
    assert.equal(
      readdirSync(blobsDir).length,
      0,
      "deleting last draft referencing inline image must GC the blob",
    );

    // Clearing via empty text + empty inlineNodes also auto-deletes and GC's blob
    const uniqueImg = makeSampleImageBase64("inline-gc-on-clear");
    await store.write("local", "sess-inline-3", {
      text: "\uE000metis:img_clear\uE001",
      attachments: [],
      comments: [],
      inlineNodes: {
        img_clear: {
          id: "img_clear",
          kind: "image",
          name: "clear.png",
          mimeType: "image/png",
          dataBase64: uniqueImg,
          sizeBytes: Buffer.from(uniqueImg, "base64").length,
        },
      },
    });
    assert.equal(readdirSync(blobsDir).length, 1);
    await store.write("local", "sess-inline-3", {
      text: "",
      attachments: [],
      comments: [],
      inlineNodes: {},
    });
    assert.equal(await store.read("local", "sess-inline-3"), null);
    assert.equal(readdirSync(blobsDir).length, 0);
  } finally {
    safeRemoveTree(metisHome);
  }
});

test("10. ComposerDraftStore: concurrent queued write/read serialization & prototype-polluting inlineNode key rejection", async () => {
  const metisHome = mkdtempSync(join(tmpdir(), "metis-drafts-concurrency-"));
  try {
    let clock = 10_000;
    const store = new ComposerDraftStore({
      metisHome,
      now: () => (clock += 100),
    });

    const imgA = makeSampleImageBase64("concurrent-blob-A");
    const imgB = makeSampleImageBase64("concurrent-blob-B");

    // Queue write(imgA) -> read -> write(imgB, which GCs imgA) -> read without awaiting in between.
    // Because read() serializes through mutationQueue, read1 must see imgA (never null/missing blob)
    // and read2 must see imgB.
    const w1 = store.write("local", "race-1", {
      text: "first",
      attachments: [
        {
          id: "img-a",
          kind: "image",
          label: "a.png",
          fileName: "a.png",
          mediaType: "image/png",
          dataBase64: imgA,
        },
      ],
      comments: [],
    });
    const r1 = store.read("local", "race-1");
    const w2 = store.write("local", "race-1", {
      text: "second",
      attachments: [
        {
          id: "img-b",
          kind: "image",
          label: "b.png",
          fileName: "b.png",
          mediaType: "image/png",
          dataBase64: imgB,
        },
      ],
      comments: [],
    });
    const r2 = store.read("local", "race-1");

    const [ok1, got1, ok2, got2] = await Promise.all([w1, r1, w2, r2]);
    assert.equal(ok1, true);
    assert.equal(ok2, true);
    assert.equal(got1?.text, "first");
    assert.equal(got1?.attachments[0]?.dataBase64, imgA);
    assert.equal(got2?.text, "second");
    assert.equal(got2?.attachments[0]?.dataBase64, imgB);

    // Reject prototype-polluting keys (`__proto__`, `constructor`, `prototype`) in inlineNodes
    for (const badKey of ["__proto__", "constructor", "prototype"]) {
      const hostileNodes = JSON.parse(
        `{"${badKey}":{"id":"${badKey}","kind":"quote","label":"q","text":"x"}}`,
      ) as Record<string, never>;
      const written = await store.write("local", `bad-${badKey}`, {
        text: "hello",
        attachments: [],
        comments: [],
        inlineNodes: hostileNodes,
      });
      assert.equal(written, false, `must reject inlineNode key ${badKey}`);
    }
  } finally {
    safeRemoveTree(metisHome);
  }
});
