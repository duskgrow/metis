import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type {
  ComposerAttachment,
  DesktopSnapshot,
  HostNode,
  MessageItem,
  SessionItem,
  SessionTelemetry,
} from "../renderer/bridge/types.ts";
import type { ElectronDesktopApi } from "../renderer/bridge/electron-ipc-types.ts";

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

const { serializePromptWithAttachments } = await import(
  "../renderer/bridge/context-serialization.ts"
);
const {
  buildSafeImageDataUrl,
  prepareMediaAttachmentsFromFiles,
} = await import("../renderer/bridge/media-attachments.ts");
const { normalizeChatHistory, normalizeWireEventMessage } = await import(
  "../renderer/bridge/dsh-event-normalizers.ts"
);
const { applyElectronStreamBatch, applySessionEvent } = await import(
  "../renderer/bridge/electron-stream.ts"
);
const { createAcpSessionPoller } = await import(
  "../renderer/bridge/electron-acp.ts"
);
const { createElectronBridge } = await import(
  "../renderer/bridge/electron-bridge.ts"
);
const { createElectronSessionActions } = await import(
  "../renderer/bridge/electron-session-actions.ts"
);
const { FloatingComposer } = await import(
  "../renderer/components/FloatingComposer.tsx"
);
const { ImageLightbox, SessionImageThumb, SessionMediaAttachmentGrid } =
  await import("../renderer/components/MediaAttachments.tsx");
const { ConversationPane } = await import(
  "../renderer/components/ConversationPane.tsx"
);
const { MetisBridgeProvider } = await import("../renderer/bridge/context.tsx");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");

const baseTelemetry: SessionTelemetry = {
  hostName: "本机",
  branch: "main",
  mcpConnected: 0,
  backgroundJobs: 0,
  tokPerSec: 0,
  cacheHitPct: 0,
  contextPct: 0,
  contextTokens: "",
};

const baseHost: HostNode = {
  id: "local",
  name: "本机",
  isLocal: true,
  status: "online",
  endpoint: "127.0.0.1",
  projects: ["metis"],
  pendingCount: 0,
  runningCount: 0,
};

function makeSession(overrides: Partial<SessionItem> = {}): SessionItem {
  return {
    id: "s-1",
    title: "测试会话",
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
    provider: "deepseek",
    model: "deepseek-chat",
    telemetry: { ...baseTelemetry },
    ...overrides,
  };
}

function withMockWindow<T>(fn: () => T): T {
  const prevWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    location: { search: "" },
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  };
  try {
    return fn();
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  }
}

function makeSnapshot(
  sessions: SessionItem[],
  messagesBySession: Record<string, MessageItem[]> = {},
  draftSession: SessionItem | null = null,
): DesktopSnapshot {
  return {
    fixture: "normal",
    isLiveMode: true,
    zoomFactor: 1,
    themePreference: "dark",
    defaultDensity: "standard",
    hiddenHostIds: [],
    effortByModel: {},
    modelCatalogByNode: {
      local: [
        {
          id: "deepseek-chat",
          provider: "deepseek",
          providerName: "DeepSeek",
          displayName: "DeepSeek Chat",
          supportsTools: true,
          supportsVision: true,
          reasoning: { kind: "none" },
          configured: true,
        },
      ],
    },
    providersByNode: {},
    mcpServersByNode: {},
    activeProvider: "deepseek",
    hosts: [baseHost],
    sessions,
    draftSession,
    activeSessionId: sessions[0]?.id ?? null,
    activeWorkspace: { hostId: "local", project: "metis", cwd: "/repo/metis" },
    messagesBySession,
    pendingApprovalsBySession: {},
    pendingQuestionsBySession: {},
    queuedMessagesBySession: {},
    workItems: [],
    identityFingerprint: "fp",
    hubUrl: "",
    hubConnected: false,
    directNodes: [],
    settingsByNode: {},
    terminals: [],
    gitStatusByCwd: {},
    worktreesByRepo: {},
  };
}

test("context-serialization excludes image and uploaded_file from <metis_context>", () => {
  const imgAtt: ComposerAttachment = {
    id: "img-1",
    kind: "image",
    label: "shot.png",
    mediaType: "image/png",
    dataBase64: "iVBORw0KGgo=",
  };
  const fileAtt: ComposerAttachment = {
    id: "uf-1",
    kind: "uploaded_file",
    label: "notes.txt",
    mediaType: "text/plain",
    dataBase64: Buffer.from("hello").toString("base64"),
  };
  const refAtt: ComposerAttachment = {
    id: "ref-1",
    kind: "file",
    label: "README.md",
    filePath: "README.md",
  };

  assert.equal(serializePromptWithAttachments("", [imgAtt, fileAtt]), "");
  assert.equal(
    serializePromptWithAttachments("请看截图", [imgAtt, fileAtt]),
    "请看截图",
  );
  const mixed = serializePromptWithAttachments("结合文件看", [
    imgAtt,
    refAtt,
    fileAtt,
  ]);
  assert.ok(mixed.includes('<file_ref path="README.md" />'));
  assert.ok(!mixed.includes("iVBORw0KGgo="));
  assert.ok(!mixed.includes("notes.txt"));
});

test("prepareMediaAttachmentsFromFiles validates image limits and non-image upload guards", async () => {
  const pngFile = new File([new Uint8Array([137, 80, 78, 71])], "a.png", {
    type: "image/png",
  });
  const bigPng = new File([new Uint8Array(2048)], "big.png", {
    type: "image/png",
  });
  const txtFile = new File(["hello world"], "readme.txt", {
    type: "text/plain",
  });

  const okRes = await prepareMediaAttachmentsFromFiles([pngFile, txtFile], {
    imageLimits: { maxImageBytes: 1024, maxImagesPerMessage: 2 },
  });
  assert.equal(okRes.errors.length, 0);
  assert.equal(okRes.added.length, 2);
  assert.equal(okRes.added[0]!.kind, "image");
  assert.equal(okRes.added[0]!.mediaType, "image/png");
  assert.ok(okRes.added[0]!.previewUrl?.startsWith("data:image/png;base64,"));
  assert.equal(okRes.added[1]!.kind, "uploaded_file");
  assert.equal(okRes.added[1]!.fileName, "readme.txt");

  const limitRes = await prepareMediaAttachmentsFromFiles([bigPng], {
    imageLimits: { maxImageBytes: 1024, maxImagesPerMessage: 2 },
  });
  assert.equal(limitRes.added.length, 0);
  assert.ok(limitRes.errors[0]?.includes("超过单张上限"));

  const countRes = await prepareMediaAttachmentsFromFiles([pngFile], {
    existingAttachments: [okRes.added[0]!],
    imageLimits: { maxImagesPerMessage: 1 },
  });
  assert.equal(countRes.added.length, 0);
  assert.ok(countRes.errors[0]?.includes("最多上传 1 张图片"));

  const blockedNonImg = await prepareMediaAttachmentsFromFiles([txtFile], {
    allowNonImageFiles: false,
    disallowNonImageReason:
      "子代理暂不支持直接上传非图片文件，请改用图片或工作区文件引用",
  });
  assert.equal(blockedNonImg.added.length, 0);
  assert.ok(blockedNonImg.errors[0]?.includes("子代理暂不支持"));
});

test("dsh-event-normalizers parses DSH image/file blocks and keeps image-only user messages", () => {
  const imageOnly = normalizeWireEventMessage(
    {
      seq: 10,
      type: "user/message",
      time: 1_700_000_000_000,
      data: {
        message: {
          id: "u-img-only",
          role: "user",
          content: [
            {
              type: "image",
              attachmentId: "att-1",
              mediaType: "image/png",
              bytes: 2048,
              width: 320,
              height: 240,
              name: "diagram.png",
            },
          ],
        },
      },
    },
    10,
  );
  assert.ok(imageOnly, "image-only user message must NOT be dropped");
  assert.equal(imageOnly.role, "user");
  assert.equal(imageOnly.content, "");
  assert.equal(imageOnly.mediaAttachments?.length, 1);
  assert.deepEqual(imageOnly.mediaAttachments?.[0], {
    id: "att-1",
    kind: "image",
    mediaType: "image/png",
    name: "diagram.png",
    bytes: 2048,
    width: 320,
    height: 240,
    attachmentId: "att-1",
  });

  const history = normalizeChatHistory([
    {
      seq: 11,
      type: "user/message",
      data: {
        message: {
          id: "u-mixed",
          role: "user",
          content: [
            { type: "text", text: "请分析这两份附件" },
            {
              type: "image",
              mediaType: "image/jpeg",
              data: "/9j/4AAQ",
              name: "photo.jpg",
            },
            {
              type: "file",
              attachmentId: "file-9",
              name: "report.csv",
              bytes: 512,
              mediaType: "text/csv",
            },
          ],
        },
      },
    },
  ]);
  assert.equal(history.length, 1);
  assert.equal(history[0]!.content, "请分析这两份附件");
  assert.equal(history[0]!.mediaAttachments?.length, 2);
  assert.equal(
    history[0]!.mediaAttachments?.[0]?.dataUrl,
    "data:image/jpeg;base64,/9j/4AAQ",
  );
  assert.deepEqual(history[0]!.mediaAttachments?.[1], {
    id: "file-9",
    kind: "file",
    mediaType: "text/csv",
    name: "report.csv",
    bytes: 512,
    attachmentId: "file-9",
  });
});

test("electron-stream reads imageLimits and reconciles image-only optimistic user bubbles cleanly", () => {
  const session = makeSession({ id: "s-mm" });
  const state = makeSnapshot([session], {
    "s-mm": [
      {
        id: "u-1700",
        seq: 1,
        role: "user",
        content: "",
        mediaAttachments: [
          {
            id: "opt-img",
            kind: "image",
            mediaType: "image/png",
            name: "shot.png",
            dataUrl: "data:image/png;base64,QUJD",
          },
        ],
        timestamp: "10:00",
      },
    ],
  });

  applyElectronStreamBatch(
    {
      seq: 1,
      flushedAt: Date.now(),
      events: [
        {
          type: "session.snapshot",
          sessionId: "s-mm",
          timestamp: Date.now(),
          payload: {
            records: [],
            projections: {
              values: {
                imageLimits: {
                  maxImageBytes: 5_000_000,
                  maxImagesPerMessage: 4,
                  mediaTypes: ["image/png", "image/jpeg"],
                },
              },
            },
          },
        },
      ],
    },
    state,
    {
      onCoordinator: () => {},
      onHydrateNode: () => {},
      onRefreshModelsAndSettings: () => {},
    },
  );
  assert.deepEqual(session.imageLimits, {
    maxImageBytes: 5_000_000,
    maxImagesPerMessage: 4,
    mediaTypes: ["image/png", "image/jpeg"],
  });

  // Authoritative DSH user/message arrives with attachmentId only -> should merge without duplicate and keep dataUrl
  applySessionEvent(
    state,
    "s-mm",
    {
      seq: 2,
      type: "user/message",
      data: {
        message: {
          id: "server-msg-1",
          role: "user",
          content: [
            {
              type: "image",
              attachmentId: "att-server-1",
              mediaType: "image/png",
              bytes: 3,
              width: 10,
              height: 10,
              name: "shot.png",
            },
          ],
        },
      },
    },
    2,
  );
  const msgs = state.messagesBySession["s-mm"]!;
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0]!.id, "server-msg-1");
  assert.equal(msgs[0]!.mediaAttachments?.[0]?.attachmentId, "att-server-1");
  assert.equal(
    msgs[0]!.mediaAttachments?.[0]?.dataUrl,
    "data:image/png;base64,QUJD",
  );
});

test("electron-acp hydrates image-only user messages and mediaAttachments from ACP events", async () => {
  const acpSession = makeSession({
    id: "acp-agy-1",
    provider: "acp:agy",
    model: "gemini-4",
  });
  const state = makeSnapshot([acpSession], {});
  const poller = createAcpSessionPoller({
    api: {
      acp: {
        enginesList: async () => ({ ok: true, data: {} }),
        engineConnect: async () => ({ ok: true, data: {} }),
        engineDisconnect: async () => ({ ok: true, data: {} }),
        engineCustom: async () => ({ ok: true, data: {} }),
        quota: async () => ({ ok: true, data: {} }),
        sessionsList: async () => ({ ok: true, data: {} }),
        sessionCreate: async () => ({ ok: true, data: {} }),
        sessionEvents: async () => ({
          ok: true,
          data: {
            events: [
              {
                seq: 1,
                timestamp: 1_700_000_000_000,
                event: {
                  kind: "message_chunk",
                  sessionId: "acp-agy-1",
                  role: "user",
                  text: "",
                  attachments: [
                    {
                      type: "image",
                      mediaType: "image/png",
                      data: "iVBORw0KGgo=",
                      name: "ui.png",
                      bytes: 8,
                    },
                  ],
                },
              },
            ],
            session: { sessionId: "acp-agy-1", state: "idle", lastSeq: 1 },
          },
        }),
        sessionPrompt: async () => ({ ok: true, data: {} }),
        sessionConfig: async () => ({ ok: true, data: {} }),
        sessionCancel: async () => ({ ok: true, data: {} }),
        sessionPermission: async () => ({ ok: true, data: {} }),
        sessionClose: async () => ({ ok: true, data: {} }),
      },
    },
    state,
    emit: () => {},
  });

  await poller.pollOnce("local", "acp-agy-1");
  poller.dispose();

  const msgs = state.messagesBySession["acp-agy-1"] ?? [];
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0]!.role, "user");
  assert.equal(msgs[0]!.content, "");
  assert.equal(msgs[0]!.mediaAttachments?.length, 1);
  assert.equal(
    msgs[0]!.mediaAttachments?.[0]?.dataUrl,
    "data:image/png;base64,iVBORw0KGgo=",
  );
  assert.equal(msgs[0]!.mediaAttachments?.[0]?.name, "ui.png");
});

test("electron-bridge getSessionAttachment caches fetched dataUrl in memory", async () => {
  let rpcCalls = 0;
  const api: ElectronDesktopApi = {
    workbench: {
      snapshot: async () => ({
        ok: true,
        data: {
          deviceId: "d1",
          publicKeyPem: "pk",
          hubConnected: false,
          nodes: [],
        },
      }),
    },
    config: { get: async () => ({ ok: true, data: {} }), update: async () => ({ ok: true, data: {} }) },
    view: { getZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }), setZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }) },
    sessions: {
      list: async () => ({ ok: true, data: [] }),
      create: async () => ({ ok: true, data: {} }),
      rename: async () => ({ ok: true, data: {} }),
      archive: async () => ({ ok: true, data: {} }),
      restore: async () => ({ ok: true, data: {} }),
      pin: async () => ({ ok: true, data: {} }),
      fork: async () => ({ ok: true, data: {} }),
      stop: async () => ({ ok: true, data: {} }),
      follow: async () => ({ ok: true, data: {} }),
      unfollow: async () => ({ ok: true, data: {} }),
      reorder: async () => ({ ok: true, data: {} }),
      getAttachment: async (req) => {
        rpcCalls += 1;
        return {
          ok: true,
          data: {
            attachment: req.attachment,
            data: "iVBORw0KGgo=",
          },
        };
      },
    },
  };
  const bridge = createElectronBridge(api);
  const ref = {
    attachmentId: "att-cache-1",
    mediaType: "image/png",
    bytes: 8,
    width: 100,
    height: 80,
    name: "cached.png",
  };
  const first = await bridge.getSessionAttachment?.("local", "s-1", ref);
  const second = await bridge.getSessionAttachment?.("local", "s-1", ref);
  assert.equal(first?.dataUrl, "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(second?.dataUrl, "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(rpcCalls, 1);
});

test("electron-session-actions sends DSH images/files, enforces subagent file guard, and sends ACP multimodal blocks", async () => {
  const sendCalls: Array<Record<string, unknown>> = [];
  const uploadCalls: Array<Record<string, unknown>> = [];
  const acpPromptCalls: Array<Record<string, unknown>> = [];

  const dshSession = makeSession({ id: "s-dsh" });
  const dshSubagent = makeSession({
    id: "s-sub",
    origin: "subagent",
    subagentMode: "continuable",
    parentSessionId: "s-dsh",
  });
  const acpSession = makeSession({
    id: "acp-agy-2",
    provider: "acp:agy",
    model: "gemini-4",
  });
  const state = makeSnapshot([dshSession, dshSubagent, acpSession], {});

  const api: ElectronDesktopApi = {
    chat: {
      history: async () => ({ ok: true, data: [] }),
      send: async (req) => {
        sendCalls.push(req as unknown as Record<string, unknown>);
        return { ok: true, data: { accepted: true } };
      },
      steer: async () => ({ ok: true, data: {} }),
      queue: async () => ({ ok: true, data: {} }),
      abort: async () => ({ ok: true, data: {} }),
      exportMarkdown: async () => ({ ok: true, data: "" }),
      uploadFile: async (req) => {
        uploadCalls.push(req as unknown as Record<string, unknown>);
        return {
          ok: true,
          data: {
            receiptId: "rcpt-42",
            file: {
              attachmentId: "file-att-42",
              name: req.name,
              bytes: 5,
            },
          },
        };
      },
    },
    acp: {
      enginesList: async () => ({ ok: true, data: {} }),
      engineConnect: async () => ({ ok: true, data: {} }),
      engineDisconnect: async () => ({ ok: true, data: {} }),
      engineCustom: async () => ({ ok: true, data: {} }),
      quota: async () => ({ ok: true, data: {} }),
      sessionsList: async () => ({ ok: true, data: {} }),
      sessionCreate: async () => ({ ok: true, data: {} }),
      sessionEvents: async () => ({ ok: true, data: { events: [] } }),
      sessionPrompt: async (req) => {
        acpPromptCalls.push(req as unknown as Record<string, unknown>);
        return { ok: true, data: { accepted: true } };
      },
      sessionConfig: async () => ({ ok: true, data: {} }),
      sessionCancel: async () => ({ ok: true, data: {} }),
      sessionPermission: async () => ({ ok: true, data: {} }),
      sessionClose: async () => ({ ok: true, data: {} }),
    },
  };

  const actions = createElectronSessionActions({
    api,
    state,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => undefined,
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });

  const imgAtt: ComposerAttachment = {
    id: "img-1",
    kind: "image",
    label: "mock.png",
    fileName: "mock.png",
    mediaType: "image/png",
    dataBase64: "iVBORw0KGgo=",
    previewUrl: "data:image/png;base64,iVBORw0KGgo=",
    bytes: 8,
    width: 120,
    height: 90,
  };
  const txtFileAtt: ComposerAttachment = {
    id: "uf-txt",
    kind: "uploaded_file",
    label: "notes.md",
    fileName: "notes.md",
    mediaType: "text/markdown",
    dataBase64: Buffer.from("# Title\nBody", "utf8").toString("base64"),
    bytes: 12,
  };
  const binFileAtt: ComposerAttachment = {
    id: "uf-bin",
    kind: "uploaded_file",
    label: "archive.zip",
    fileName: "archive.zip",
    mediaType: "application/zip",
    dataBase64: Buffer.from([0x50, 0x4b, 0x00, 0x04]).toString("base64"),
    bytes: 4,
  };

  // 1. DSH image + uploaded file
  await actions.sendMessage("s-dsh", "", {
    attachments: [imgAtt, txtFileAtt],
  });
  assert.equal(uploadCalls.length, 1);
  assert.equal(uploadCalls[0]!.agentId, "s-dsh");
  assert.equal(uploadCalls[0]!.name, "notes.md");
  assert.equal(sendCalls.length, 1);
  assert.equal(sendCalls[0]!.text, "");
  assert.deepEqual(sendCalls[0]!.attachments, [
    {
      type: "image",
      mediaType: "image/png",
      data: "iVBORw0KGgo=",
      name: "mock.png",
    },
    { type: "file", receiptId: "rcpt-42" },
  ]);
  const dshOptimistic = state.messagesBySession["s-dsh"]?.[0];
  assert.equal(dshOptimistic?.mediaAttachments?.length, 2);
  assert.equal(
    dshOptimistic?.mediaAttachments?.[0]?.dataUrl,
    "data:image/png;base64,iVBORw0KGgo=",
  );

  // 2. DSH subagent blocks non-image uploaded_file
  const subBlocked = await actions.sendMessage("s-sub", "处理文件", {
    attachments: [txtFileAtt],
  });
  assert.equal(subBlocked?.ok, false);
  assert.ok(subBlocked?.error?.includes("子代理暂不支持直接上传非图片文件"));
  assert.equal(uploadCalls.length, 1);
  assert.equal(sendCalls.length, 1);

  // 3. ACP image + text file sends blocks
  await actions.sendMessage("acp-agy-2", "分析截图和文档", {
    attachments: [imgAtt, txtFileAtt],
  });
  assert.equal(acpPromptCalls.length, 1);
  assert.deepEqual(acpPromptCalls[0]!.blocks, [
    { type: "text", text: "分析截图和文档" },
    {
      type: "image",
      mimeType: "image/png",
      data: "iVBORw0KGgo=",
      name: "mock.png",
    },
    {
      type: "resource",
      resource: {
        uri: "file:///uploaded/notes.md",
        mimeType: "text/markdown",
        text: "# Title\nBody",
      },
    },
  ]);
  assert.equal(
    state.messagesBySession["acp-agy-2"]?.[0]?.mediaAttachments?.length,
    2,
  );

  // 4. ACP binary file is rejected cleanly
  const acpBinRes = await actions.sendMessage("acp-agy-2", "解压缩", {
    attachments: [binFileAtt],
  });
  assert.equal(acpBinRes?.ok, false);
  assert.ok(acpBinRes?.error?.includes("当前 ACP 引擎仅支持上传图片或文本文件"));
  assert.equal(acpPromptCalls.length, 1);

  // 5. Draft DSH session materializes first, then uploads file with real sessionId and sends multimodal parts
  const draftSession = makeSession({
    id: "draft:local:metis",
    isDraft: true,
    title: "新会话",
  });
  const draftState = makeSnapshot([], {}, draftSession);
  const draftUploadCalls: Array<Record<string, unknown>> = [];
  const draftSendCalls: Array<Record<string, unknown>> = [];
  const draftActions = createElectronSessionActions({
    api: {
      sessions: {
        list: async () => ({ ok: true, data: [] }),
        create: async () => ({ ok: true, data: { sessionId: "s-materialized-1" } }),
        rename: async () => ({ ok: true, data: {} }),
        archive: async () => ({ ok: true, data: {} }),
        restore: async () => ({ ok: true, data: {} }),
        pin: async () => ({ ok: true, data: {} }),
        fork: async () => ({ ok: true, data: {} }),
        stop: async () => ({ ok: true, data: {} }),
        follow: async () => ({ ok: true, data: {} }),
        unfollow: async () => ({ ok: true, data: {} }),
        reorder: async () => ({ ok: true, data: {} }),
      },
      chat: {
        history: async () => ({ ok: true, data: [] }),
        send: async (req) => {
          draftSendCalls.push(req as unknown as Record<string, unknown>);
          return { ok: true, data: { accepted: true } };
        },
        steer: async () => ({ ok: true, data: {} }),
        queue: async () => ({ ok: true, data: {} }),
        abort: async () => ({ ok: true, data: {} }),
        exportMarkdown: async () => ({ ok: true, data: "" }),
        uploadFile: async (req) => {
          draftUploadCalls.push(req as unknown as Record<string, unknown>);
          return {
            ok: true,
            data: {
              receiptId: "rcpt-draft-1",
              file: { attachmentId: "f-draft-1", name: req.name, bytes: 12 },
            },
          };
        },
      },
    },
    state: draftState,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => undefined,
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });

  await draftActions.sendMessage("draft:local:metis", "", {
    attachments: [imgAtt, txtFileAtt],
  });
  assert.equal(draftUploadCalls.length, 1);
  assert.equal(draftUploadCalls[0]!.agentId, "s-materialized-1");
  assert.equal(draftSendCalls.length, 1);
  assert.equal(draftSendCalls[0]!.sessionId, "s-materialized-1");
  assert.deepEqual(draftSendCalls[0]!.attachments, [
    {
      type: "image",
      mediaType: "image/png",
      data: "iVBORw0KGgo=",
      name: "mock.png",
    },
    { type: "file", receiptId: "rcpt-draft-1" },
  ]);
  assert.equal(
    draftState.messagesBySession["s-materialized-1"]?.[0]?.mediaAttachments
      ?.length,
    2,
  );
});

test("FloatingComposer, MediaAttachments, and ConversationPane render multimodal UI cleanly", () => {
  const session = makeSession({ id: "s-ui" });
  const imgChip: ComposerAttachment = {
    id: "img-ui-1",
    kind: "image",
    label: "preview.png",
    fileName: "preview.png",
    mediaType: "image/png",
    dataBase64: "iVBORw0KGgo=",
    previewUrl: "data:image/png;base64,iVBORw0KGgo=",
    bytes: 1024,
    width: 640,
    height: 480,
  };
  const fileChip: ComposerAttachment = {
    id: "uf-ui-1",
    kind: "uploaded_file",
    label: "spec.md",
    fileName: "spec.md",
    mediaType: "text/markdown",
    dataBase64: "IyBTcGVj",
    bytes: 2048,
  };

  // 1. FloatingComposer with image-only draft enables send button and renders image/file chips + hidden inputs
  const composerHtml = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(FloatingComposer, {
        session,
        disabled: false,
        isLiveMode: true,
        activeModels: [
          {
            id: "deepseek-chat",
            provider: "deepseek",
            providerName: "DeepSeek",
            displayName: "DeepSeek Chat",
            reasoning: { kind: "none" },
            configured: true,
          },
        ],
        draftOverride: {
          text: "",
          attachments: [imgChip, fileChip],
          nonce: 1,
        },
        onSend: () => {},
        onStop: () => {},
      }),
    ),
  );
  assert.ok(composerHtml.includes('data-testid="composer-image-input"'));
  assert.ok(composerHtml.includes('data-testid="composer-file-input"'));
  assert.ok(composerHtml.includes('data-testid="composer-image-chip"'));
  assert.ok(composerHtml.includes('data-testid="composer-file-chip"'));
  assert.ok(composerHtml.includes("data:image/png;base64,iVBORw0KGgo="));
  assert.ok(composerHtml.includes("spec.md"));
  // Submit button should be enabled (not disabled) for attachment-only prompt
  assert.ok(
    composerHtml.includes('class="btn-primary composer-action-btn" title="发送 (Enter)"'),
    "Send button should be enabled when multimodal image/file attachments exist without text",
  );

  // 2. SessionMediaAttachmentGrid renders inline image, lazy attachmentId placeholder, and file chip
  const mediaGridHtml = renderToStaticMarkup(
    React.createElement(SessionMediaAttachmentGrid, {
      hostId: "local",
      sessionId: "s-ui",
      attachments: [
        {
          id: "m-inline",
          kind: "image",
          mediaType: "image/png",
          name: "inline.png",
          dataUrl: "data:image/png;base64,iVBORw0KGgo=",
          bytes: 512,
        },
        {
          id: "m-lazy",
          kind: "image",
          mediaType: "image/png",
          name: "remote.png",
          attachmentId: "att-remote-1",
          bytes: 4096,
          width: 800,
          height: 600,
        },
        {
          id: "m-file",
          kind: "file",
          name: "data.csv",
          bytes: 1536,
        },
      ],
    }),
  );
  assert.ok(mediaGridHtml.includes('data-testid="message-image-thumb"'));
  assert.ok(mediaGridHtml.includes("data:image/png;base64,iVBORw0KGgo="));
  assert.ok(mediaGridHtml.includes('data-attachment-id="att-remote-1"'));
  assert.ok(mediaGridHtml.includes('data-state="loading"'));
  assert.ok(mediaGridHtml.includes('data-testid="message-file-chip"'));
  assert.ok(mediaGridHtml.includes("data.csv"));

  // 3. ImageLightbox renders full modal with dimensions & filename
  const lightboxHtml = renderToStaticMarkup(
    React.createElement(
      KeyboardProvider,
      null,
      React.createElement(ImageLightbox, {
        item: {
          src: "data:image/png;base64,iVBORw0KGgo=",
          name: "preview.png",
          width: 640,
          height: 480,
          bytes: 1024,
          mediaType: "image/png",
        },
        onClose: () => {},
      }),
    ),
  );
  assert.ok(lightboxHtml.includes('data-testid="media-lightbox"'));
  assert.ok(lightboxHtml.includes("preview.png"));
  assert.ok(lightboxHtml.includes("640 × 480"));

  // 4. ConversationPane renders image-only user message media cleanly
  const snap = makeSnapshot([session], {
    "s-ui": [
      {
        id: "msg-img-1",
        seq: 1,
        role: "user",
        content: "",
        mediaAttachments: [
          {
            id: "m1",
            kind: "image",
            mediaType: "image/png",
            name: "chat-shot.png",
            dataUrl: "data:image/png;base64,iVBORw0KGgo=",
          },
        ],
        timestamp: "10:00",
      },
    ],
  });
  const paneHtml = withMockWindow(() =>
    renderToStaticMarkup(
      React.createElement(
        MetisBridgeProvider,
        null,
        React.createElement(
          KeyboardProvider,
          null,
          React.createElement(ConversationPane, {
            snapshot: snap,
            session,
            sidebarOpen: true,
            onRenameSession: () => {},
            onArchiveToggle: () => {},
            onCreateSession: () => {},
            onSendPrompt: () => {},
            onStopRun: () => {},
            onResolveApproval: () => {},
            onAnswerQuestion: () => {},
            onReconnectHost: () => {},
          }),
        ),
      ),
    ),
  );
  assert.ok(paneHtml.includes('data-testid="message-media-attachments"'));
  assert.ok(paneHtml.includes("chat-shot.png"));

  // 5. FloatingComposer source includes '+' popover upload buttons for images & files
  const composerSource = readFileSync(
    new URL("../renderer/components/FloatingComposer.tsx", import.meta.url),
    "utf8",
  );
  assert.ok(composerSource.includes('data-testid="composer-upload-image-btn"'));
  assert.ok(composerSource.includes('data-testid="composer-upload-file-btn"'));
  assert.ok(composerSource.includes("上传图片"));
  assert.ok(composerSource.includes("上传文件"));
});

test("dsh-event-normalizers unwraps nested block.attachment for image and file blocks (C1)", () => {
  const msg = normalizeWireEventMessage(
    {
      seq: 20,
      type: "user/message",
      time: 1_700_000_100_000,
      data: {
        message: {
          id: "u-nested-att",
          role: "user",
          content: [
            {
              type: "image",
              attachment: {
                attachmentId: "nested-img-1",
                mediaType: "image/webp",
                bytes: 4096,
                width: 640,
                height: 480,
                name: "nested.webp",
                originalDimensions: { width: 1280, height: 960 },
              },
            },
            {
              type: "file",
              attachment: {
                attachmentId: "nested-file-1",
                mediaType: "application/pdf",
                bytes: 8192,
                name: "spec.pdf",
              },
            },
          ],
        },
      },
    },
    20,
  );
  assert.ok(msg);
  assert.equal(msg.mediaAttachments?.length, 2);
  assert.deepEqual(msg.mediaAttachments?.[0], {
    id: "nested-img-1",
    kind: "image",
    mediaType: "image/webp",
    name: "nested.webp",
    bytes: 4096,
    width: 640,
    height: 480,
    originalDimensions: { width: 1280, height: 960 },
    attachmentId: "nested-img-1",
  });
  assert.deepEqual(msg.mediaAttachments?.[1], {
    id: "nested-file-1",
    kind: "file",
    mediaType: "application/pdf",
    name: "spec.pdf",
    bytes: 8192,
    attachmentId: "nested-file-1",
  });
});

test("buildSafeImageDataUrl enforces raster image allowlist across normalizers, ACP, and getSessionAttachment (C3)", async () => {
  assert.equal(
    buildSafeImageDataUrl("iVBORw0KGgo=\n", "image/png"),
    "data:image/png;base64,iVBORw0KGgo=",
  );
  assert.equal(
    buildSafeImageDataUrl("/9j/4AAQ", "image/jpg"),
    "data:image/jpeg;base64,/9j/4AAQ",
  );
  assert.equal(
    buildSafeImageDataUrl("data:image/webp;base64,UklGRg==", "image/png"),
    "data:image/webp;base64,UklGRg==",
  );
  assert.equal(
    buildSafeImageDataUrl("data:image/gif;base64,R0lGODlh", "image/gif"),
    "data:image/gif;base64,R0lGODlh",
  );

  // Reject unsafe MIME types and schemes
  assert.equal(
    buildSafeImageDataUrl("PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+", "image/svg+xml"),
    undefined,
  );
  assert.equal(
    buildSafeImageDataUrl("data:image/svg+xml;base64,PHN2Zz4=", "image/png"),
    undefined,
  );
  assert.equal(
    buildSafeImageDataUrl("data:text/html;base64,PHNjcmlwdD4=", "image/png"),
    undefined,
  );
  assert.equal(
    buildSafeImageDataUrl("javascript:alert(1)", "image/png"),
    undefined,
  );
  assert.equal(
    buildSafeImageDataUrl("not!valid@base64", "image/png"),
    undefined,
  );

  // DSH normalizer rejects SVG data URLs
  const svgMsg = normalizeWireEventMessage(
    {
      seq: 30,
      type: "user/message",
      data: {
        message: {
          id: "u-svg",
          role: "user",
          content: [
            {
              type: "image",
              mediaType: "image/svg+xml",
              data: "data:image/svg+xml;base64,PHN2Zz4=",
            },
          ],
        },
      },
    },
    30,
  );
  assert.equal(svgMsg?.mediaAttachments?.[0]?.dataUrl, undefined);

  // electron-bridge getSessionAttachment rejects SVG/HTML responses
  const bridge = createElectronBridge({
    workbench: {
      snapshot: async () => ({
        ok: true,
        data: { deviceId: "d1", publicKeyPem: "pk", hubConnected: false, nodes: [] },
      }),
    },
    config: { get: async () => ({ ok: true, data: {} }), update: async () => ({ ok: true, data: {} }) },
    view: {
      getZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }),
      setZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }),
    },
    sessions: {
      list: async () => ({ ok: true, data: [] }),
      create: async () => ({ ok: true, data: {} }),
      rename: async () => ({ ok: true, data: {} }),
      archive: async () => ({ ok: true, data: {} }),
      restore: async () => ({ ok: true, data: {} }),
      pin: async () => ({ ok: true, data: {} }),
      fork: async () => ({ ok: true, data: {} }),
      stop: async () => ({ ok: true, data: {} }),
      follow: async () => ({ ok: true, data: {} }),
      unfollow: async () => ({ ok: true, data: {} }),
      reorder: async () => ({ ok: true, data: {} }),
      getAttachment: async () => ({
        ok: true,
        data: {
          attachment: {
            attachmentId: "att-evil",
            mediaType: "image/svg+xml",
          },
          data: "data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==",
        },
      }),
    },
  });
  const blocked = await bridge.getSessionAttachment?.("local", "s-1", {
    attachmentId: "att-evil",
    mediaType: "image/svg+xml",
  });
  assert.equal(blocked, null);
});

test("ACP out-of-line attachmentId hydrates without inline data and lazy-fetches with engine='acp' (C3)", async () => {
  const acpSession = makeSession({
    id: "acp-agy-ool",
    provider: "acp:agy",
    model: "gemini-4",
  });
  const state = makeSnapshot([acpSession], {});
  const poller = createAcpSessionPoller({
    api: {
      acp: {
        enginesList: async () => ({ ok: true, data: {} }),
        engineConnect: async () => ({ ok: true, data: {} }),
        engineDisconnect: async () => ({ ok: true, data: {} }),
        engineCustom: async () => ({ ok: true, data: {} }),
        quota: async () => ({ ok: true, data: {} }),
        sessionsList: async () => ({ ok: true, data: {} }),
        sessionCreate: async () => ({ ok: true, data: {} }),
        sessionEvents: async () => ({
          ok: true,
          data: {
            events: [
              {
                seq: 1,
                timestamp: 1_700_000_000_000,
                event: {
                  kind: "message_chunk",
                  sessionId: "acp-agy-ool",
                  role: "user",
                  text: "看这张图",
                  attachments: [
                    {
                      type: "image",
                      attachmentId: "acp-att-99",
                      mediaType: "image/png",
                      bytes: 2048,
                      name: "out-of-line.png",
                    },
                    {
                      type: "image",
                      mediaType: "image/svg+xml",
                      data: "data:image/svg+xml;base64,PHN2Zz4=",
                    },
                  ],
                },
              },
            ],
            session: { sessionId: "acp-agy-ool", state: "idle", lastSeq: 1 },
          },
        }),
        sessionPrompt: async () => ({ ok: true, data: {} }),
        sessionConfig: async () => ({ ok: true, data: {} }),
        sessionCancel: async () => ({ ok: true, data: {} }),
        sessionPermission: async () => ({ ok: true, data: {} }),
        sessionClose: async () => ({ ok: true, data: {} }),
      },
    },
    state,
    emit: () => {},
  });

  await poller.pollOnce("local", "acp-agy-ool");
  poller.dispose();

  const msgs = state.messagesBySession["acp-agy-ool"] ?? [];
  assert.equal(msgs.length, 1);
  // Unsafe SVG without attachmentId is dropped; out-of-line attachmentId is hydrated cleanly
  assert.equal(msgs[0]!.mediaAttachments?.length, 1);
  assert.deepEqual(msgs[0]!.mediaAttachments?.[0], {
    id: "acp-att-99",
    kind: "image",
    mediaType: "image/png",
    name: "out-of-line.png",
    bytes: 2048,
    attachmentId: "acp-att-99",
  });

  // electron-bridge passes engine: "acp" and optional dimensions for ACP sessions
  const receivedReqs: Array<Record<string, unknown>> = [];
  const bridge = createElectronBridge({
    workbench: {
      snapshot: async () => ({
        ok: true,
        data: { deviceId: "d1", publicKeyPem: "pk", hubConnected: false, nodes: [] },
      }),
    },
    config: { get: async () => ({ ok: true, data: {} }), update: async () => ({ ok: true, data: {} }) },
    view: {
      getZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }),
      setZoom: async () => ({ ok: true, data: { zoomFactor: 1 } }),
    },
    sessions: {
      list: async () => ({ ok: true, data: [] }),
      create: async () => ({ ok: true, data: {} }),
      rename: async () => ({ ok: true, data: {} }),
      archive: async () => ({ ok: true, data: {} }),
      restore: async () => ({ ok: true, data: {} }),
      pin: async () => ({ ok: true, data: {} }),
      fork: async () => ({ ok: true, data: {} }),
      stop: async () => ({ ok: true, data: {} }),
      follow: async () => ({ ok: true, data: {} }),
      unfollow: async () => ({ ok: true, data: {} }),
      reorder: async () => ({ ok: true, data: {} }),
      getAttachment: async (req) => {
        receivedReqs.push(req as unknown as Record<string, unknown>);
        return {
          ok: true,
          data: {
            attachment: {
              attachmentId: req.attachment.attachmentId,
              mediaType: req.attachment.mediaType,
            },
            data: "iVBORw0KGgo=",
          },
        };
      },
    },
  });

  const fetched = await bridge.getSessionAttachment?.("local", "acp-agy-ool", {
    attachmentId: "acp-att-99",
    mediaType: "image/png",
    bytes: 2048,
    name: "out-of-line.png",
  });
  assert.equal(fetched?.dataUrl, "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(receivedReqs.length, 1);
  assert.equal(receivedReqs[0]!.engine, "acp");
  assert.equal(
    (receivedReqs[0]!.attachment as Record<string, unknown>).width,
    undefined,
  );
});

test("sendMessage returns { ok: false, error } on all failure paths and rolls back ACP optimistic bubbles (R2)", async () => {
  const imgAtt: ComposerAttachment = {
    id: "img-fail-1",
    kind: "image",
    label: "fail.png",
    fileName: "fail.png",
    mediaType: "image/png",
    dataBase64: "iVBORw0KGgo=",
    previewUrl: "data:image/png;base64,iVBORw0KGgo=",
    bytes: 8,
  };

  // 1. Existing ACP sessionPrompt failure rolls back optimistic bubble and returns { ok: false }
  const acpExisting = makeSession({
    id: "acp-agy-fail",
    provider: "acp:agy",
    model: "gemini-4",
  });
  const acpState = makeSnapshot([acpExisting], { "acp-agy-fail": [] });
  const acpActions = createElectronSessionActions({
    api: {
      acp: {
        enginesList: async () => ({ ok: true, data: {} }),
        engineConnect: async () => ({ ok: true, data: {} }),
        engineDisconnect: async () => ({ ok: true, data: {} }),
        engineCustom: async () => ({ ok: true, data: {} }),
        quota: async () => ({ ok: true, data: {} }),
        sessionsList: async () => ({ ok: true, data: {} }),
        sessionCreate: async () => ({ ok: false, error: "create failed" }),
        sessionEvents: async () => ({ ok: true, data: { events: [] } }),
        sessionPrompt: async () => ({ ok: false, error: "prompt rejected" }),
        sessionConfig: async () => ({ ok: true, data: {} }),
        sessionCancel: async () => ({ ok: true, data: {} }),
        sessionPermission: async () => ({ ok: true, data: {} }),
        sessionClose: async () => ({ ok: true, data: {} }),
      },
    },
    state: acpState,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => undefined,
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });

  const acpPromptFail = await acpActions.sendMessage("acp-agy-fail", "检查图片", {
    attachments: [imgAtt],
  });
  assert.equal(acpPromptFail?.ok, false);
  assert.ok(acpPromptFail?.error);
  assert.equal(acpState.messagesBySession["acp-agy-fail"]?.length, 0);
  assert.equal(acpExisting.status, "idle");

  // 2. Existing non-acp-id ACP sessionCreate failure rolls back optimistic bubble and returns { ok: false }
  const coldAcp = makeSession({
    id: "pending-acp-1",
    provider: "acp:agy",
    model: "gemini-4",
  });
  const coldAcpState = makeSnapshot([coldAcp], { "pending-acp-1": [] });
  const coldAcpActions = createElectronSessionActions({
    api: {
      acp: {
        enginesList: async () => ({ ok: true, data: {} }),
        engineConnect: async () => ({ ok: true, data: {} }),
        engineDisconnect: async () => ({ ok: true, data: {} }),
        engineCustom: async () => ({ ok: true, data: {} }),
        quota: async () => ({ ok: true, data: {} }),
        sessionsList: async () => ({ ok: true, data: {} }),
        sessionCreate: async () => ({ ok: false, error: "spawn failed" }),
        sessionEvents: async () => ({ ok: true, data: { events: [] } }),
        sessionPrompt: async () => ({ ok: true, data: {} }),
        sessionConfig: async () => ({ ok: true, data: {} }),
        sessionCancel: async () => ({ ok: true, data: {} }),
        sessionPermission: async () => ({ ok: true, data: {} }),
        sessionClose: async () => ({ ok: true, data: {} }),
      },
    },
    state: coldAcpState,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => undefined,
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });
  const coldFail = await coldAcpActions.sendMessage("pending-acp-1", "hi", {
    attachments: [imgAtt],
  });
  assert.equal(coldFail?.ok, false);
  assert.equal(coldAcpState.messagesBySession["pending-acp-1"]?.length, 0);
  assert.equal(coldAcp.status, "idle");

  // 3. Existing DSH chat.send failure returns { ok: false, error }
  const dshExisting = makeSession({ id: "s-dsh-fail" });
  const dshState = makeSnapshot([dshExisting], { "s-dsh-fail": [] });
  const dshActions = createElectronSessionActions({
    api: {
      chat: {
        history: async () => ({ ok: true, data: [] }),
        send: async () => ({ ok: false, error: "rpc timeout" }),
        steer: async () => ({ ok: false, error: "rpc timeout" }),
        queue: async () => ({ ok: false, error: "rpc timeout" }),
        abort: async () => ({ ok: true, data: {} }),
        exportMarkdown: async () => ({ ok: true, data: "" }),
      },
    },
    state: dshState,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => undefined,
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });
  const dshFail = await dshActions.sendMessage("s-dsh-fail", "hello", {
    attachments: [imgAtt],
  });
  assert.equal(dshFail?.ok, false);
  assert.ok(dshFail?.error);

  // 4. Draft DSH chat.send failure returns { ok: false, error } and strips optimistic bubble
  const draftDsh = makeSession({
    id: "draft:local:fail-dsh",
    isDraft: true,
    title: "新会话",
  });
  const draftDshState = makeSnapshot([], {}, draftDsh);
  const draftDshActions = createElectronSessionActions({
    api: {
      sessions: {
        list: async () => ({ ok: true, data: [] }),
        create: async () => ({ ok: true, data: { sessionId: "s-real-fail" } }),
        rename: async () => ({ ok: true, data: {} }),
        archive: async () => ({ ok: true, data: {} }),
        restore: async () => ({ ok: true, data: {} }),
        pin: async () => ({ ok: true, data: {} }),
        fork: async () => ({ ok: true, data: {} }),
        stop: async () => ({ ok: true, data: {} }),
        follow: async () => ({ ok: true, data: {} }),
        unfollow: async () => ({ ok: true, data: {} }),
        reorder: async () => ({ ok: true, data: {} }),
      },
      chat: {
        history: async () => ({ ok: true, data: [] }),
        send: async () => ({ ok: false, error: "backend unavailable" }),
        steer: async () => ({ ok: false, error: "backend unavailable" }),
        queue: async () => ({ ok: false, error: "backend unavailable" }),
        abort: async () => ({ ok: true, data: {} }),
        exportMarkdown: async () => ({ ok: true, data: "" }),
      },
    },
    state: draftDshState,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => undefined,
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });
  const draftDshFail = await draftDshActions.sendMessage(
    "draft:local:fail-dsh",
    "try send",
    { attachments: [imgAtt] },
  );
  assert.equal(draftDshFail?.ok, false);
  assert.equal(draftDshState.messagesBySession["s-real-fail"]?.length, 0);

  // 5. Draft ACP sessionPrompt failure returns { ok: false, error } and strips optimistic bubble
  const draftAcp = makeSession({
    id: "draft:local:fail-acp",
    isDraft: true,
    title: "新会话",
    provider: "acp:agy",
    model: "gemini-4",
  });
  const draftAcpState = makeSnapshot([], {}, draftAcp);
  draftAcpState.modelCatalogByNode.local = [
    {
      id: "gemini-4",
      provider: "acp:agy",
      providerName: "AGY",
      displayName: "Gemini 4",
      supportsTools: true,
      supportsVision: true,
      reasoning: { kind: "none" },
      configured: true,
    },
  ];
  const draftAcpActions = createElectronSessionActions({
    api: {
      acp: {
        enginesList: async () => ({ ok: true, data: {} }),
        engineConnect: async () => ({ ok: true, data: {} }),
        engineDisconnect: async () => ({ ok: true, data: {} }),
        engineCustom: async () => ({ ok: true, data: {} }),
        quota: async () => ({ ok: true, data: {} }),
        sessionsList: async () => ({ ok: true, data: {} }),
        sessionCreate: async () => ({
          ok: true,
          data: { session: { sessionId: "acp-agy-created-fail" } },
        }),
        sessionEvents: async () => ({ ok: true, data: { events: [] } }),
        sessionPrompt: async () => ({ ok: false, error: "acp prompt error" }),
        sessionConfig: async () => ({ ok: true, data: {} }),
        sessionCancel: async () => ({ ok: true, data: {} }),
        sessionPermission: async () => ({ ok: true, data: {} }),
        sessionClose: async () => ({ ok: true, data: {} }),
      },
    },
    state: draftAcpState,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => undefined,
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });
  const draftAcpFail = await draftAcpActions.sendMessage(
    "draft:local:fail-acp",
    "acp draft",
    { attachments: [imgAtt] },
  );
  assert.equal(draftAcpFail?.ok, false);
  assert.equal(
    draftAcpState.messagesBySession["acp-agy-created-fail"]?.length,
    0,
  );
});

test("prepareMediaAttachmentsFromFiles enforces pre-decode BMP cap and aggregate uploaded-file count & byte caps (R4)", async () => {
  // 1. Pre-decode raw size cap for unsupported image format (.bmp > 40 MiB)
  const hugeBmp = new File([new Uint8Array([66, 77])], "huge.bmp", {
    type: "image/bmp",
  });
  Object.defineProperty(hugeBmp, "size", { value: 45 * 1024 * 1024 });
  const bmpRes = await prepareMediaAttachmentsFromFiles([hugeBmp]);
  assert.equal(bmpRes.added.length, 0);
  assert.ok(bmpRes.errors[0]?.includes("超过转码大小上限"));

  // 2. Per-message uploaded-file count cap (max 8)
  const nineFiles = Array.from({ length: 9 }, (_, i) =>
    new File([`file-${i}`], `doc-${i + 1}.txt`, { type: "text/plain" }),
  );
  const countRes = await prepareMediaAttachmentsFromFiles(nineFiles);
  assert.equal(countRes.added.length, 8);
  assert.equal(countRes.errors.length, 1);
  assert.ok(countRes.errors[0]?.includes("最多上传 8 个文件"));

  // 3. Aggregate uploaded-file byte cap (14 MiB across files; each <= 10 MiB)
  const eightMbA = new File(["a"], "a.bin", { type: "application/octet-stream" });
  Object.defineProperty(eightMbA, "size", { value: 8 * 1024 * 1024 });
  const eightMbB = new File(["b"], "b.bin", { type: "application/octet-stream" });
  Object.defineProperty(eightMbB, "size", { value: 8 * 1024 * 1024 });
  const aggRes = await prepareMediaAttachmentsFromFiles([eightMbA, eightMbB]);
  assert.equal(aggRes.added.length, 1);
  assert.equal(aggRes.added[0]!.fileName, "a.bin");
  assert.equal(aggRes.errors.length, 1);
  assert.ok(aggRes.errors[0]?.includes("文件总大小超过单条消息上限"));
});

test("SessionImageThumb stays stable across originalDimensions re-renders and supports click-to-retry (R3 + N3)", async () => {
  // Minimal DOM environment for mounting SessionImageThumb with react-dom/client
  class TinyEvent {
    readonly type: string;
    readonly bubbles: boolean;
    defaultPrevented = false;
    cancelBubble = false;
    target: TinyNode | null = null;
    currentTarget: TinyNode | null = null;
    eventPhase = 0;
    constructor(type: string, init: { bubbles?: boolean } = {}) {
      this.type = type;
      this.bubbles = Boolean(init.bubbles);
    }
    preventDefault() {
      this.defaultPrevented = true;
    }
    stopPropagation() {
      this.cancelBubble = true;
    }
  }
  class TinyNode {
    readonly nodeType: number;
    readonly nodeName: string;
    ownerDocument: TinyDoc | null;
    parentNode: TinyNode | null = null;
    readonly childNodes: TinyNode[] = [];
    nodeValue: string | null = null;
    private listeners = new Map<string, Array<(e: TinyEvent) => void>>();
    constructor(nodeType: number, nodeName: string, doc: TinyDoc | null) {
      this.nodeType = nodeType;
      this.nodeName = nodeName;
      this.ownerDocument = doc;
    }
    get firstChild() {
      return this.childNodes[0] ?? null;
    }
    get lastChild() {
      return this.childNodes[this.childNodes.length - 1] ?? null;
    }
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i >= 0 ? (this.parentNode.childNodes[i + 1] ?? null) : null;
    }
    get textContent(): string {
      if (this.nodeType === 3 || this.nodeType === 8) return this.nodeValue ?? "";
      return this.childNodes.map((c) => c.textContent).join("");
    }
    set textContent(v: string) {
      if (this.nodeType === 3 || this.nodeType === 8) {
        this.nodeValue = String(v);
        return;
      }
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes.length = 0;
      if (v && this.ownerDocument) {
        this.appendChild(this.ownerDocument.createTextNode(String(v)));
      }
    }
    appendChild<T extends TinyNode>(child: T): T {
      if (child.parentNode) child.parentNode.removeChild(child);
      child.parentNode = this;
      this.childNodes.push(child);
      return child;
    }
    insertBefore<T extends TinyNode>(child: T, ref: TinyNode | null): T {
      if (!ref) return this.appendChild(child);
      if (child.parentNode) child.parentNode.removeChild(child);
      const i = this.childNodes.indexOf(ref);
      if (i < 0) return this.appendChild(child);
      child.parentNode = this;
      this.childNodes.splice(i, 0, child);
      return child;
    }
    removeChild<T extends TinyNode>(child: T): T {
      const i = this.childNodes.indexOf(child);
      if (i >= 0) {
        this.childNodes.splice(i, 1);
        child.parentNode = null;
      }
      return child;
    }
    addEventListener(type: string, fn: (e: TinyEvent) => void) {
      const list = this.listeners.get(type) ?? [];
      if (!list.includes(fn)) list.push(fn);
      this.listeners.set(type, list);
    }
    removeEventListener(type: string, fn: (e: TinyEvent) => void) {
      const list = this.listeners.get(type);
      if (!list) return;
      this.listeners.set(
        type,
        list.filter((f) => f !== fn),
      );
    }
    dispatchEvent(event: TinyEvent): boolean {
      event.target = this;
      let cur: TinyNode | null = this;
      while (cur && !event.cancelBubble) {
        event.currentTarget = cur;
        for (const fn of [...(cur.listeners.get(event.type) ?? [])]) {
          fn.call(cur, event);
        }
        cur = event.bubbles ? cur.parentNode : null;
      }
      return !event.defaultPrevented;
    }
  }
  class TinyEl extends TinyNode {
    readonly tagName: string;
    readonly namespaceURI: string;
    readonly style: Record<string, string> = {};
    private attrs = new Map<string, string>();
    constructor(tag: string, doc: TinyDoc, ns = "http://www.w3.org/1999/xhtml") {
      super(1, tag.toUpperCase(), doc);
      this.tagName = ns === "http://www.w3.org/1999/xhtml" ? tag.toUpperCase() : tag;
      this.namespaceURI = ns;
    }
    get className() {
      return this.attrs.get("class") ?? "";
    }
    set className(v: string) {
      this.attrs.set("class", String(v));
    }
    setAttribute(k: string, v: string) {
      this.attrs.set(k.toLowerCase(), String(v));
    }
    setAttributeNS(_ns: string | null, k: string, v: string) {
      this.setAttribute(k, v);
    }
    removeAttribute(k: string) {
      this.attrs.delete(k.toLowerCase());
    }
    getAttribute(k: string) {
      return this.attrs.get(k.toLowerCase()) ?? null;
    }
    findFirst(pred: (el: TinyEl) => boolean): TinyEl | null {
      for (const c of this.childNodes) {
        if (c instanceof TinyEl) {
          if (pred(c)) return c;
          const hit = c.findFirst(pred);
          if (hit) return hit;
        }
      }
      return null;
    }
  }
  class TinyDoc extends TinyNode {
    readonly defaultView: Record<string, unknown>;
    readonly body: TinyEl;
    readonly documentElement: TinyEl;
    constructor(win: Record<string, unknown>) {
      super(9, "#document", null);
      this.defaultView = win;
      this.documentElement = new TinyEl("html", this);
      this.body = new TinyEl("body", this);
      this.appendChild(this.documentElement);
      this.documentElement.appendChild(this.body);
    }
    createElement(tag: string) {
      return new TinyEl(tag, this);
    }
    createElementNS(ns: string, tag: string) {
      return new TinyEl(tag, this, ns);
    }
    createTextNode(text: string) {
      const n = new TinyNode(3, "#text", this);
      n.nodeValue = String(text);
      return n;
    }
    createComment(text: string) {
      const n = new TinyNode(8, "#comment", this);
      n.nodeValue = String(text);
      return n;
    }
  }

  const win: Record<string, unknown> = {
    location: { search: "" },
    navigator: { platform: "Linux", userAgent: "NodeTest" },
    addEventListener: () => {},
    removeEventListener: () => {},
    HTMLIFrameElement: class {},
  };
  const doc = new TinyDoc(win);
  win.document = doc;

  const keys = [
    "window",
    "document",
    "navigator",
    "Node",
    "Element",
    "HTMLElement",
    "Event",
    "HTMLIFrameElement",
    "IS_REACT_ACT_ENVIRONMENT",
  ] as const;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const k of keys) saved.set(k, Object.getOwnPropertyDescriptor(globalThis, k));
  const def = (k: string, value: unknown) =>
    Object.defineProperty(globalThis, k, {
      value,
      configurable: true,
      writable: true,
    });
  def("window", win);
  def("document", doc);
  def("navigator", win.navigator);
  def("Node", TinyNode);
  def("Element", TinyEl);
  def("HTMLElement", TinyEl);
  def("Event", TinyEvent);
  def("HTMLIFrameElement", win.HTMLIFrameElement);
  def("IS_REACT_ACT_ENVIRONMENT", true);

  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container as unknown as HTMLElement);

  try {
    // 1. Re-render stability with fresh originalDimensions object & fresh inline callback
    let loadCount = 0;
    const loadCalls: Array<Record<string, unknown>> = [];
    const makeLoader = () => async (
      _h: string,
      _s: string,
      att: Record<string, unknown>,
    ) => {
      loadCount += 1;
      loadCalls.push(att);
      return { dataUrl: "data:image/png;base64,QUJD" };
    };

    await act(async () => {
      root.render(
        React.createElement(SessionImageThumb, {
          hostId: "local",
          sessionId: "acp-agy-1",
          item: {
            id: "m-stable",
            kind: "image",
            attachmentId: "att-stable-1",
            mediaType: "image/png",
            name: "stable.png",
            originalDimensions: { width: 800, height: 600 },
          },
          loadAttachment: makeLoader(),
        }),
      );
      await Promise.resolve();
    });

    assert.equal(loadCount, 1);
    assert.equal(loadCalls[0]!.width, undefined);
    assert.equal(loadCalls[0]!.height, undefined);
    const imgEl1 = container.findFirst((el) => el.tagName === "IMG");
    assert.ok(imgEl1, "image should be rendered in ready state");
    assert.equal(imgEl1.getAttribute("src"), "data:image/png;base64,QUJD");

    // Re-render with NEW originalDimensions object reference + NEW loader function
    await act(async () => {
      root.render(
        React.createElement(SessionImageThumb, {
          hostId: "local",
          sessionId: "acp-agy-1",
          item: {
            id: "m-stable",
            kind: "image",
            attachmentId: "att-stable-1",
            mediaType: "image/png",
            name: "stable.png",
            originalDimensions: { width: 800, height: 600 },
          },
          loadAttachment: makeLoader(),
        }),
      );
      await Promise.resolve();
    });

    assert.equal(
      loadCount,
      1,
      "must NOT re-fetch or reset to loading when attachment key is already resolved",
    );
    assert.ok(container.findFirst((el) => el.tagName === "IMG"));

    // 2. Click-to-retry transitions error -> ready on second attempt
    let retryAttempts = 0;
    const flakyLoader = async () => {
      retryAttempts += 1;
      if (retryAttempts === 1) return null;
      return { dataUrl: "data:image/png;base64,UkVUUlk=" };
    };

    await act(async () => {
      root.render(
        React.createElement(SessionImageThumb, {
          hostId: "local",
          sessionId: "s-retry",
          item: {
            id: "m-retry",
            kind: "image",
            attachmentId: "att-retry-1",
            mediaType: "image/png",
            name: "retry.png",
          },
          loadAttachment: flakyLoader,
        }),
      );
      await Promise.resolve();
    });

    assert.equal(retryAttempts, 1);
    const errBtn = container.findFirst(
      (el) =>
        el.tagName === "BUTTON" && el.getAttribute("data-state") === "error",
    );
    assert.ok(errBtn, "error state should render a clickable retry button");
    assert.ok(errBtn.textContent.includes("点击重试"));

    await act(async () => {
      errBtn.dispatchEvent(new TinyEvent("click", { bubbles: true }));
      await Promise.resolve();
    });

    assert.equal(retryAttempts, 2);
    const imgAfterRetry = container.findFirst((el) => el.tagName === "IMG");
    assert.ok(imgAfterRetry, "retry should resolve into ready image");
    assert.equal(
      imgAfterRetry.getAttribute("src"),
      "data:image/png;base64,UkVUUlk=",
    );
  } finally {
    act(() => {
      root.unmount();
    });
    for (const k of keys) {
      const prev = saved.get(k);
      if (prev) Object.defineProperty(globalThis, k, prev);
      else delete (globalThis as Record<string, unknown>)[k];
    }
  }
});
