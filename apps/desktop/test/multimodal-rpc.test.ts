import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  MetisNodeHandle,
  MetisRemoteStream,
  NodeConnectionConfig,
  NodeConnectionState,
} from "@metis/dsh-adapter";
import {
  DesktopConfigStore,
  METIS_IPC_CHANNELS,
  createNodeRpcAdapter,
  registerNativeIpc,
  type DesktopConfig,
  type DesktopNodeItem,
  type DesktopSnapshot,
  type NativeIpcMain,
  type NodeConnectionPoolLike,
} from "../dist/main.js";
import { buildPromptContent } from "../dist/node-rpc-helpers.js";

function createStubHandle(
  nodeId: string,
  invokeImpl: (
    service: string,
    method: string,
    args: readonly unknown[],
  ) => unknown,
  fetchJsonImpl?: (path: string, init?: RequestInit) => unknown,
): MetisNodeHandle {
  const emptyStream: MetisRemoteStream<unknown, unknown> = {
    send() {},
    end() {},
    dispose() {},
    [Symbol.asyncIterator]() {
      return {
        async next() {
          return { done: true, value: undefined };
        },
        async return() {
          return { done: true, value: undefined };
        },
      };
    },
  };
  let state: NodeConnectionState = "connected";
  return {
    nodeId,
    getState: () => state,
    onStateChange: () => () => {},
    async invoke<T = unknown>(
      service: string,
      method: string,
      args: readonly unknown[] = [],
    ): Promise<T> {
      return (await invokeImpl(service, method, args)) as T;
    },
    openStream<TOut = unknown, TIn = unknown>() {
      return emptyStream as MetisRemoteStream<TOut, TIn>;
    },
    onEvent: () => () => {},
    onWaterfall: () => () => {},
    async fetchJson<T = unknown>(path: string, init?: RequestInit): Promise<T> {
      if (fetchJsonImpl) return (await fetchJsonImpl(path, init)) as T;
      return {} as T;
    },
    async fetchText(): Promise<string> {
      return "";
    },
    async dispose() {
      state = "disconnected";
    },
  };
}

function createStubPool(handle: MetisNodeHandle): NodeConnectionPoolLike {
  let connected = false;
  return {
    async connectNode(_config: NodeConnectionConfig) {
      connected = true;
      return handle;
    },
    getNode: (id) => (connected && id === handle.nodeId ? handle : undefined),
    listNodeIds: () => (connected ? [handle.nodeId] : []),
    async disconnectNode() {
      connected = false;
      await handle.dispose();
    },
    async dispose() {
      connected = false;
      await handle.dispose();
    },
  };
}

const SAMPLE_CONFIG: DesktopConfig = {
  version: 1,
  deviceId: "desktop-mm-test",
  deviceLabel: "MM Test Desktop",
  publicKeyPem: "PUBLIC",
  privateKeyPem: "PRIVATE",
  directNodes: [],
  enableLocalPrivate: true,
};

const SAMPLE_NODES: readonly DesktopNodeItem[] = [
  {
    id: "local-private",
    name: "Local",
    kind: "local-private",
    platform: "linux",
    status: "online",
    tags: ["local"],
    baseUrl: "http://127.0.0.1:4310",
  },
];

test("buildPromptContent omits empty/whitespace text when typed multimodal parts are present", () => {
  const imagePart = {
    type: "image",
    mediaType: "image/png",
    data: "iVBORw0KGgo=",
    name: "screenshot.png",
  };
  const filePart = {
    type: "file",
    receiptId: "rcpt-1",
  };

  // Empty text + image -> no empty text block
  assert.deepEqual(buildPromptContent("", [imagePart]), [imagePart]);

  // Whitespace-only text + image & file -> no whitespace-only text block
  assert.deepEqual(buildPromptContent("   \n\t ", [imagePart, filePart]), [
    imagePart,
    filePart,
  ]);

  // Non-empty text + image -> text first, then image
  assert.deepEqual(buildPromptContent("explain this", [imagePart]), [
    { type: "text", text: "explain this" },
    imagePart,
  ]);

  // Empty text + no valid typed parts -> keeps fallback text block
  assert.deepEqual(buildPromptContent("", [{ kind: "ui-chip" }]), [
    { type: "text", text: "" },
  ]);

  // Strict allowlist: skips unknown types, non-raster image MIMEs, malformed entries,
  // strips extra properties, and caps at 16 attachments
  const dirtyAttachments = [
    { type: "system", text: "injected" },
    { type: "image", mediaType: "image/svg+xml", data: "PHN2Zz4=" },
    { type: "image", mediaType: "IMAGE/PNG", data: "QUJD", name: "ok.png", evil: 123 },
    { type: "file", receiptId: "rcpt-clean", injectedField: true },
    { type: "file", name: "no-receipt.txt" },
  ];
  assert.deepEqual(buildPromptContent("", dirtyAttachments), [
    { type: "image", mediaType: "image/png", data: "QUJD", name: "ok.png" },
    { type: "file", receiptId: "rcpt-clean" },
  ]);

  const twentyImages = Array.from({ length: 20 }, (_, i) => ({
    type: "image",
    mediaType: "image/png",
    data: "QUJD",
    name: `img-${i}.png`,
  }));
  const capped = buildPromptContent("", twentyImages);
  assert.equal(capped.length, 16);
});

test("node-rpc-dispatch supports attachment-only chat:send/steer, chat:uploadFile, and sessions:attachment", async () => {
  const invokes: Array<{
    service: string;
    method: string;
    args: readonly unknown[];
  }> = [];

  const fetches: string[] = [];
  const legacyAcpFetches: string[] = [];

  const handle = createStubHandle(
    "local-private",
    (service, method, args) => {
      invokes.push({ service, method, args });
      if (service === "fileUploads" && method === "upload") {
        return {
          receiptId: "rcpt-upload-1",
          file: {
            attachmentId: "att-file-1",
            name: "report.pdf",
            bytes: 512,
          },
        };
      }
      if (service === "session" && method === "attachment") {
        return {
          attachment: (args[0] as { attachment: unknown }).attachment,
          data: "iVBORw0KGgo=",
        };
      }
      return { accepted: true };
    },
    (path) => {
      fetches.push(path);
      if (path.startsWith("/api/metis/sessions/")) {
        throw new Error(
          `dsh-adapter: fetchJson(${path}) failed with HTTP 404: {"ok":false,"code":"NOT_FOUND"}`,
        );
      }
      legacyAcpFetches.push(path);
      return {
        ok: true,
        attachment: {
          attachmentId: "11111111-2222-3333-4444-555555555555",
          mediaType: "image/png",
          bytes: 42,
          name: "acp-shot.png",
        },
        data: "QUJD",
      };
    },
  );

  let idSeq = 0;
  const adapter = createNodeRpcAdapter({
    getConfig: () => SAMPLE_CONFIG,
    getNodes: () => SAMPLE_NODES,
    pool: createStubPool(handle),
    nextId: () => `req-${++idSeq}`,
  });

  try {
    // 1. Attachment-only chat:send with empty text omits empty text block
    const sendEmptyText = await adapter.call("local-private", "chat:send", {
      sessionId: "sess-1",
      text: "",
      attachments: [
        {
          type: "image",
          mediaType: "image/png",
          data: "iVBORw0KGgo=",
          name: "shot.png",
        },
      ],
    });
    assert.equal(sendEmptyText.ok, true);
    assert.deepEqual(invokes[0], {
      service: "session",
      method: "prompt",
      args: [
        {
          requestId: "req-1",
          sessionId: "sess-1",
          mode: "queue",
          content: [
            {
              type: "image",
              mediaType: "image/png",
              data: "iVBORw0KGgo=",
              name: "shot.png",
            },
          ],
        },
      ],
    });

    // 2. Attachment-only chat:steer with omitted text field succeeds
    const steerNoText = await adapter.call("local-private", "chat:steer", {
      sessionId: "sess-1",
      attachments: [{ type: "file", receiptId: "rcpt-upload-1" }],
    });
    assert.equal(steerNoText.ok, true);
    assert.deepEqual(invokes[1], {
      service: "session",
      method: "prompt",
      args: [
        {
          requestId: "req-2",
          sessionId: "sess-1",
          mode: "steer",
          content: [{ type: "file", receiptId: "rcpt-upload-1" }],
        },
      ],
    });

    // 3. Missing both text and attachments still returns INVALID_REQUEST
    const missingBoth = await adapter.call("local-private", "chat:send", {
      sessionId: "sess-1",
    });
    assert.equal(missingBoth.ok, false);
    if (!missingBoth.ok) assert.equal(missingBoth.code, "INVALID_REQUEST");

    // 4. chat:uploadFile resolves agentId from agentId or sessionId and invokes fileUploads/upload
    const uploadBySession = await adapter.call(
      "local-private",
      "chat:uploadFile",
      {
        sessionId: "sess-1",
        data: "JVBERi0xLjQ=",
        name: "report.pdf",
      },
    );
    assert.equal(uploadBySession.ok, true);
    assert.deepEqual(invokes[2], {
      service: "fileUploads",
      method: "upload",
      args: ["sess-1", { data: "JVBERi0xLjQ=", name: "report.pdf" }],
    });

    const uploadByAgent = await adapter.call(
      "local-private",
      "chat:uploadFile",
      {
        agentId: "agent-2",
        data: "YWJj",
      },
    );
    assert.equal(uploadByAgent.ok, true);
    assert.deepEqual(invokes[3], {
      service: "fileUploads",
      method: "upload",
      args: ["agent-2", { data: "YWJj" }],
    });

    const uploadInvalid = await adapter.call(
      "local-private",
      "chat:uploadFile",
      {
        sessionId: "sess-1",
      },
    );
    assert.equal(uploadInvalid.ok, false);
    if (!uploadInvalid.ok) assert.equal(uploadInvalid.code, "INVALID_REQUEST");

    // Oversized base64 payload (> 15 MiB) rejected with file_too_large
    const uploadTooLarge = await adapter.call(
      "local-private",
      "chat:uploadFile",
      {
        sessionId: "sess-1",
        data: "A".repeat(15 * 1024 * 1024 + 4),
        name: "huge.bin",
      },
    );
    assert.equal(uploadTooLarge.ok, false);
    if (!uploadTooLarge.ok) {
      assert.equal(uploadTooLarge.code, "INVALID_REQUEST");
      assert.equal(uploadTooLarge.error, "file_too_large");
    }

    // 5. sessions:attachment validates ImageAttachmentRef and invokes session/attachment
    const attRef = {
      attachmentId: "att-img-1",
      mediaType: "image/png",
      bytes: 1024,
      width: 640,
      height: 480,
      name: "shot.png",
      originalDimensions: { width: 1280, height: 960 },
    };
    const attRes = await adapter.call("local-private", "sessions:attachment", {
      sessionId: "sess-1",
      attachment: attRef,
    });
    assert.equal(attRes.ok, true);
    assert.deepEqual(invokes[4], {
      service: "session",
      method: "attachment",
      args: [{ sessionId: "sess-1", attachment: attRef }],
    });

    // DSH rejects non-raster mediaType (e.g. image/svg+xml)
    const attSvgRejected = await adapter.call(
      "local-private",
      "sessions:attachment",
      {
        sessionId: "sess-1",
        attachment: { ...attRef, mediaType: "image/svg+xml" },
      },
    );
    assert.equal(attSvgRejected.ok, false);
    if (!attSvgRejected.ok) {
      assert.equal(attSvgRejected.code, "INVALID_REQUEST");
      assert.equal(attSvgRejected.error, "unsupported_attachment_media_type");
    }

    // ACP routing via explicit engine: "acp" (dimensions optional)
    const acpAttRes = await adapter.call(
      "local-private",
      "sessions:attachment",
      {
        sessionId: "custom-acp-sess",
        engine: "acp",
        attachment: {
          attachmentId: "11111111-2222-3333-4444-555555555555",
        },
      },
    );
    assert.equal(acpAttRes.ok, true);
    if (acpAttRes.ok) {
      assert.deepEqual(acpAttRes.data, {
        attachment: {
          attachmentId: "11111111-2222-3333-4444-555555555555",
          mediaType: "image/png",
          bytes: 42,
          name: "acp-shot.png",
        },
        data: "QUJD",
      });
    }
    assert.equal(
      legacyAcpFetches[0],
      "/api/metis/acp/sessions/attachment?sessionId=custom-acp-sess&attachmentId=11111111-2222-3333-4444-555555555555",
    );

    // ACP routing via sessionId prefix (`acp:` and `acp-`) when engine is omitted
    const acpPrefixRes = await adapter.call(
      "local-private",
      "sessions:attachment",
      {
        sessionId: "acp:agy-1",
        attachment: {
          attachmentId: "11111111-2222-3333-4444-555555555555",
        },
      },
    );
    assert.equal(acpPrefixRes.ok, true);
    assert.equal(
      legacyAcpFetches[1],
      "/api/metis/acp/sessions/attachment?sessionId=acp%3Aagy-1&attachmentId=11111111-2222-3333-4444-555555555555",
    );
    assert.ok(fetches.some((p) => p.startsWith("/api/metis/sessions/attachment?")));

    // ACP rejects invalid attachmentId (traversal)
    const acpBadId = await adapter.call(
      "local-private",
      "sessions:attachment",
      {
        sessionId: "acp-agy-1",
        attachment: { attachmentId: "../etc/passwd" },
      },
    );
    assert.equal(acpBadId.ok, false);
    if (!acpBadId.ok) {
      assert.equal(acpBadId.code, "INVALID_REQUEST");
      assert.equal(acpBadId.error, "invalid_attachment_id");
    }

    const attInvalid = await adapter.call(
      "local-private",
      "sessions:attachment",
      {
        sessionId: "sess-1",
        attachment: { attachmentId: "att-img-1" },
      },
    );
    assert.equal(attInvalid.ok, false);
    if (!attInvalid.ok) assert.equal(attInvalid.code, "INVALID_REQUEST");
  } finally {
    await adapter.dispose();
  }
});

test("registerNativeIpc wires metis:chat:uploadFile and metis:sessions:attachment to nodeRpc", async () => {
  const dir = mkdtempSync(join(tmpdir(), "metis-mm-ipc-"));
  try {
    const configStore = new DesktopConfigStore(join(dir, "config.json"));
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
    const rpcCalls: Array<{
      nodeId: string;
      method: string;
      params: unknown;
    }> = [];
    const snapshot: DesktopSnapshot = {
      generatedAt: 1,
      activeNodeId: "local-private",
      nodes: SAMPLE_NODES,
      hubConfigured: false,
      localServerStatus: "running",
    };

    const ipc = registerNativeIpc({
      ipcMain,
      configStore,
      getSnapshot: () => snapshot,
      refreshNodes: async () => {},
      nodeRpc: {
        async call<T = unknown>(
          nodeId: string,
          method: string,
          params: unknown,
        ) {
          rpcCalls.push({ nodeId, method, params });
          return { ok: true, data: { method } as T };
        },
      },
    });

    assert.ok(handlers.has(METIS_IPC_CHANNELS.chatUploadFile));
    assert.ok(handlers.has(METIS_IPC_CHANNELS.sessionsAttachment));

    const uploadHandler = handlers.get(METIS_IPC_CHANNELS.chatUploadFile)!;
    const uploadRes = await uploadHandler(
      {},
      { nodeId: "local-private", sessionId: "s-1", data: "QUJD", name: "a.txt" },
    );
    assert.deepEqual(uploadRes, {
      ok: true,
      data: { method: "chat:uploadFile" },
    });

    const attHandler = handlers.get(METIS_IPC_CHANNELS.sessionsAttachment)!;
    const attRes = await attHandler(
      {},
      {
        nodeId: "local-private",
        sessionId: "s-1",
        attachment: {
          attachmentId: "id-1",
          mediaType: "image/png",
          bytes: 10,
          width: 1,
          height: 1,
        },
      },
    );
    assert.deepEqual(attRes, {
      ok: true,
      data: { method: "sessions:attachment" },
    });

    assert.equal(rpcCalls.length, 2);
    assert.equal(rpcCalls[0]?.method, "chat:uploadFile");
    assert.equal(rpcCalls[1]?.method, "sessions:attachment");

    ipc.dispose();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
