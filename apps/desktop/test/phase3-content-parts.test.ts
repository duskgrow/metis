import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import type {
  HostSessionEventsResponse,
  MetisPromptContentPart,
} from "@metis/protocol/runtime";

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
      specifier.startsWith(".") &&
      !/\.[cm]?[jt]sx?$/.test(specifier) &&
      context.parentURL?.includes("/renderer/")
    ) {
      for (const ext of [".ts", ".tsx"]) {
        try {
          const candidate = new URL(`${specifier}${ext}`, context.parentURL);
          if (existsSync(fileURLToPath(candidate))) {
            return {
              url: pathToFileURL(fileURLToPath(candidate)).href,
              shortCircuit: true,
            };
          }
        } catch {
          // Fall through.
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

const { createSentinelToken, serializeComposerDocument } = await import(
  "../renderer/components/composer-document.ts"
);
const {
  createElectronSessionActions,
  prepareAcpContentParts,
  prepareDshContentParts,
} = await import("../renderer/bridge/electron-session-actions.ts");
const { applyMetisSessionEventsToDesktopState } = await import(
  "../renderer/bridge/runtime-events.ts"
);
const { normalizeWireEventMessage } = await import(
  "../renderer/bridge/dsh-event-normalizers.ts"
);
const { buildInitialLiveSnapshot } = await import(
  "../renderer/bridge/electron-hydrate.ts"
);
const {
  contentPartsToComposerDraft,
  prepareUserMessageParts,
} = await import("../renderer/components/UserMessageContentParts.tsx");
const { ConversationPane } = await import(
  "../renderer/components/ConversationPane.tsx"
);
const { MetisBridgeProvider } = await import("../renderer/bridge/context.tsx");
const { KeyboardProvider } = await import("../renderer/keyboard/context.tsx");

function withMockWindow<T>(fn: () => T): T {
  const prev = (globalThis as Record<string, unknown>).window;
  (globalThis as Record<string, unknown>).window = {
    location: { search: "", href: "http://localhost/" },
    addEventListener: () => {},
    removeEventListener: () => {},
    matchMedia: () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  };
  try {
    return fn();
  } finally {
    if (prev === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = prev;
    }
  }
}

function makeHost(id = "local") {
  return {
    id,
    name: "本机",
    isLocal: true,
    status: "online" as const,
    lifecycle: "active" as const,
    endpoint: "local",
    projects: ["metis"],
    pendingCount: 0,
    runningCount: 0,
  };
}

function makeSession(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: `Session ${id}`,
    hostId: "local",
    hostName: "本机",
    isRemote: false,
    project: "metis",
    cwd: "/repo/metis",
    branch: "main",
    status: "idle" as const,
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    permissionPreset: "default" as const,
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
    ...overrides,
  };
}

const SAMPLE_PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
const SAMPLE_PNG_URL = `data:image/png;base64,${SAMPLE_PNG_BASE64}`;

test("1. prepareDshContentParts & prepareAcpContentParts preserve exact [text, image, pasted_text, file_ref, text] order", async () => {
  const doc = {
    rawBuffer: `请看截图 ${createSentinelToken("img_1")} 以及 ${createSentinelToken("paste_1")} 和 ${createSentinelToken("fref_1")}，帮我定位原因。`,
    inlineNodes: {
      img_1: {
        id: "img_1",
        kind: "image" as const,
        name: "error.png",
        mimeType: "image/png",
        dataBase64: SAMPLE_PNG_BASE64,
        previewUrl: SAMPLE_PNG_URL,
        sizeBytes: 24,
        width: 800,
        height: 600,
      },
      paste_1: {
        id: "paste_1",
        kind: "pasted_text" as const,
        label: "粘贴片段 · 7 行",
        text: "l1\nl2\nl3\nl4\nl5\nl6\nl7",
        lineCount: 7,
      },
      fref_1: {
        id: "fref_1",
        kind: "file_ref" as const,
        path: "src/app.ts",
        label: "src/app.ts:10-24",
        startLine: 10,
        endLine: 24,
      },
    },
  };

  const serialized = serializeComposerDocument(doc);
  assert.deepEqual(
    serialized.contentParts.map((p) => p.type),
    ["text", "image", "text", "pasted_text", "text", "file_ref", "text"],
  );

  // DSH: uploads image via chat:uploadFile and replaces receiptId IN-PLACE at index 1
  const uploadCalls: Array<{ name?: string; data: string }> = [];
  const dshPrepared = await prepareDshContentParts({
    api: {
      chat: {
        uploadFile: async (payload: { name?: string; data: string }) => {
          uploadCalls.push({ name: payload.name, data: payload.data });
          return {
            ok: true,
            data: { receiptId: "rcpt-inline-1" },
          };
        },
      },
    } as never,
    nodeId: "local",
    sessionId: "sess-1",
    isSubagent: false,
    contentParts: serialized.contentParts,
  });
  assert.equal(dshPrepared.ok, true);
  if (!dshPrepared.ok) return;
  assert.equal(uploadCalls.length, 1);
  assert.deepEqual(
    dshPrepared.wireContentParts.map((p) => p.type),
    ["text", "image", "text", "pasted_text", "text", "file_ref", "text"],
    "DSH wireContentParts must keep exact visual order without shuffling image to end",
  );
  const wireImg = dshPrepared.wireContentParts[1];
  assert.ok(wireImg && wireImg.type === "image");
  assert.equal(wireImg.receiptId, "rcpt-inline-1");
  assert.equal(wireImg.dataBase64, undefined);
  assert.equal(dshPrepared.receiptByPartIndex.get(1), "rcpt-inline-1");

  // ACP: keeps inline image dataBase64 in exact order
  const acpPrepared = prepareAcpContentParts(serialized.contentParts);
  assert.equal(acpPrepared.ok, true);
  if (!acpPrepared.ok) return;
  assert.deepEqual(
    acpPrepared.wireContentParts.map((p) => p.type),
    ["text", "image", "text", "pasted_text", "text", "file_ref", "text"],
  );
  const acpImg = acpPrepared.wireContentParts[1];
  assert.ok(acpImg && acpImg.type === "image");
  assert.equal(acpImg.dataBase64, SAMPLE_PNG_BASE64);

  // ACP: rejects binary non-image file honestly
  const acpRejected = prepareAcpContentParts([
    { type: "text", text: "hi" },
    {
      type: "file",
      name: "report.pdf",
      mimeType: "application/pdf",
      dataBase64: "JVBERi0xLjQ=",
    },
  ]);
  assert.equal(acpRejected.ok, false);
  if (!acpRejected.ok) {
    assert.ok(
      acpRejected.error.includes("ACP"),
      "ACP must fail honestly on unsupported binary non-image files",
    );
  }
});

test("2. createElectronSessionActions sendMessage dispatches ordered contentParts, stores optimistic contentParts, and merges authoritative echo", async () => {
  const session = makeSession("sess-order-1", {
    provider: "deepseek",
    model: "deepseek-chat",
  });
  const snap = buildInitialLiveSnapshot([makeHost()], [session]);
  snap.modelCatalogByNode.local = [
    {
      id: "deepseek-chat",
      provider: "deepseek",
      providerName: "DeepSeek",
      displayName: "DeepSeek Chat",
      reasoning: { kind: "none" },
      configured: true,
    },
  ];
  snap.messagesBySession[session.id] = [];

  const sentPayloads: Array<Record<string, unknown>> = [];
  const actions = createElectronSessionActions({
    api: {
      chat: {
        uploadFile: async () => ({
          ok: true,
          data: { receiptId: "rcpt-dsh-99" },
        }),
        send: async (payload: Record<string, unknown>) => {
          sentPayloads.push(payload);
          return { ok: true };
        },
        steer: async () => ({ ok: true }),
        queue: async () => ({ ok: true }),
      },
    } as never,
    state: snap,
    emit: () => {},
    recordError: () => {},
    nodeIdFor: () => "local",
    resolveWorkspaceId: () => undefined,
    followActive: async () => {},
    hydrateAndSync: async () => {},
  });

  const parts: MetisPromptContentPart[] = [
    { type: "text", text: "开头 " },
    {
      type: "image",
      name: "ui.png",
      mimeType: "image/png",
      dataBase64: SAMPLE_PNG_BASE64,
      previewUrl: SAMPLE_PNG_URL,
      sizeBytes: 24,
    },
    {
      type: "pasted_text",
      label: "粘贴片段 · 6 行",
      text: "a\nb\nc\nd\ne\nf",
      lineCount: 6,
    },
    {
      type: "file_ref",
      path: "src/index.ts",
      startLine: 12,
      endLine: 30,
    },
    { type: "text", text: " 结尾" },
  ];

  const res = await actions.sendMessage(session.id, "开头 结尾", {
    mode: "send",
    contentParts: parts,
  });
  assert.equal(res.ok, true);
  assert.equal(sentPayloads.length, 1);

  const wireParts = sentPayloads[0]!.contentParts as MetisPromptContentPart[];
  assert.deepEqual(
    wireParts.map((p) => p.type),
    ["text", "image", "pasted_text", "file_ref", "text"],
  );
  assert.equal(
    wireParts[1]!.type === "image" ? wireParts[1]!.receiptId : undefined,
    "rcpt-dsh-99",
  );

  // Optimistic message stores ordered contentParts with previewUrl intact
  const optimistic = snap.messagesBySession[session.id]?.[0];
  assert.ok(optimistic && optimistic.role === "user");
  assert.deepEqual(
    optimistic.contentParts?.map((p) => p.type),
    ["text", "image", "pasted_text", "file_ref", "text"],
  );

  // Authoritative user_message echo (without previewUrl) preserves optimistic previewUrl & order
  const eventsRes: HostSessionEventsResponse = {
    sessionId: session.id,
    protocol: "dsh",
    state: "running",
    nextSeq: 1,
    truncated: false,
    events: [
      {
        seq: 1,
        kind: "user_message",
        id: "srv-user-1",
        timestampMs: Date.now(),
        text: "开头 结尾",
        contentParts: wireParts,
      },
    ],
  };
  applyMetisSessionEventsToDesktopState(snap, "local", eventsRes);
  const echoed = snap.messagesBySession[session.id]?.[0];
  assert.ok(echoed && echoed.id === "srv-user-1");
  assert.deepEqual(
    echoed.contentParts?.map((p) => p.type),
    ["text", "image", "pasted_text", "file_ref", "text"],
  );
  assert.equal(
    echoed.contentParts?.[1]?.type === "image"
      ? echoed.contentParts[1].previewUrl
      : undefined,
    SAMPLE_PNG_URL,
    "authoritative echo must retain optimistic previewUrl so inline thumbnail does not flicker",
  );

  // DSH wire normalizer also recovers interleaved contentParts from ordered content blocks
  const dshReloaded = normalizeWireEventMessage({
    id: "dsh-user-2",
    seq: 2,
    type: "user/message",
    data: {
      content: [
        { type: "text", text: "看图 " },
        {
          type: "image",
          name: "reloaded.png",
          mimeType: "image/png",
          attachmentId: "rcpt-dsh-99",
        },
        {
          type: "text",
          text: ' <file_ref path="src/main.ts" lines="5-12" /> 请修改',
        },
      ],
    },
  });
  assert.ok(dshReloaded?.contentParts);
  assert.deepEqual(
    dshReloaded.contentParts.map((p) => p.type),
    ["text", "image", "file_ref", "text"],
  );
});

test("3. ConversationPane renders interleaved user contentParts in exact DOM order and preserves legacy user messages", () => {
  const session = makeSession("sess-render-1");
  const interleavedParts: MetisPromptContentPart[] = [
    { type: "text", text: "请看截图 " },
    {
      type: "image",
      name: "interleaved.png",
      mimeType: "image/png",
      previewUrl: SAMPLE_PNG_URL,
      width: 320,
      height: 180,
      sizeBytes: 24,
      receiptId: "rcpt-1",
    },
    {
      type: "pasted_text",
      label: "粘贴片段 · 10 行",
      text: Array.from({ length: 10 }, (_, i) => `row-${i + 1}`).join("\n"),
      lineCount: 10,
    },
    {
      type: "file_ref",
      path: "src/app.ts",
      startLine: 10,
      endLine: 24,
    },
    {
      type: "quote",
      text: "quoted assistant line",
      source: "assistant",
      label: "引用 · 第 1 轮",
    },
    { type: "text", text: " 帮我修复" },
  ];

  const snap = buildInitialLiveSnapshot([makeHost()], [session]);
  snap.messagesBySession[session.id] = [
    {
      id: "msg-interleaved",
      seq: 1,
      role: "user",
      content: "请看截图 帮我修复",
      contentParts: interleavedParts,
      mediaAttachments: [
        {
          id: "ma-1",
          kind: "image",
          mediaType: "image/png",
          name: "interleaved.png",
          attachmentId: "rcpt-1",
          dataUrl: SAMPLE_PNG_URL,
        },
      ],
      timestamp: "10:00",
    },
    {
      id: "msg-legacy",
      seq: 2,
      role: "user",
      content: "Legacy plain message body",
      attachments: [
        {
          id: "att-legacy",
          kind: "file",
          label: "legacy.ts",
          filePath: "src/legacy.ts",
        },
      ],
      timestamp: "10:01",
    },
  ];

  const html = withMockWindow(() =>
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
            onOpenFile: () => {},
          }),
        ),
      ),
    ),
  );

  // Verify exact interleaved DOM ordering
  const idx0 = html.indexOf('data-part-index="0" data-part-type="text"');
  const idx1 = html.indexOf('data-part-index="1" data-part-type="image"');
  const idx2 = html.indexOf('data-part-index="2" data-part-type="pasted_text"');
  const idx3 = html.indexOf('data-part-index="3" data-part-type="file_ref"');
  const idx4 = html.indexOf('data-part-index="4" data-part-type="quote"');
  const idx5 = html.indexOf('data-part-index="5" data-part-type="text"');

  assert.ok(
    idx0 >= 0 && idx1 > idx0 && idx2 > idx1 && idx3 > idx2 && idx4 > idx3 && idx5 > idx4,
    `Expected strictly ascending interleaved DOM indices, got [${idx0}, ${idx1}, ${idx2}, ${idx3}, ${idx4}, ${idx5}]`,
  );
  assert.ok(html.includes("粘贴片段 · 10 行"));
  assert.ok(html.includes("src/app.ts:10-24"));
  assert.ok(html.includes("引用 · 第 1 轮"));
  assert.ok(html.includes(SAMPLE_PNG_URL));
  // Already-inlined media attachment must not render a duplicate SessionMediaAttachmentGrid
  assert.equal(html.includes('data-testid="message-media-attachments"'), false);

  // Legacy message still renders via existing UserMessageAttachments + plain body
  assert.ok(html.includes("Legacy plain message body"));
  assert.ok(html.includes("legacy.ts"));

  // Leading <metis_context> inside contentParts[0] is cleanly extracted without leaking XML
  const withContext = prepareUserMessageParts({
    id: "msg-ctx",
    seq: 3,
    role: "user",
    content: "修复",
    contentParts: [
      {
        type: "text",
        text: '<metis_context>\n<diff_comments count="1">\n<comment path="src/x.ts" lines="4">fix me</comment>\n</diff_comments>\n</metis_context>\n请看 ',
      },
      { type: "file_ref", path: "src/x.ts", startLine: 4 },
    ],
    timestamp: "10:02",
  });
  assert.equal(withContext.hasStructuredParts, true);
  assert.equal(withContext.nonInterleavedAttachments.length, 1);
  assert.equal(withContext.nonInterleavedAttachments[0]?.kind, "diff_comments");
  assert.equal(
    withContext.displayParts.some(
      (p) => p.type === "text" && p.text.includes("<metis_context>"),
    ),
    false,
    "raw <metis_context> XML must never leak into rendered displayParts",
  );

  // Edit & Fork draft reconstruction round-trips exact interleaved positions
  const reconstructed = contentPartsToComposerDraft(interleavedParts);
  const reserialized = serializeComposerDocument(reconstructed.doc);
  assert.deepEqual(
    reserialized.contentParts.map((p) => p.type),
    ["text", "image", "pasted_text", "file_ref", "quote", "text"],
  );
});

test("4. Security & round-trip edge cases: closing-tag breakout, SVG-in-img rejection, and prototype-key PUA sentinels", async () => {
  const { formatMetisInlineContextPart } = await import(
    "@metis/protocol/runtime"
  );
  const { parseInlineContextPartsFromText } = await import(
    "../renderer/bridge/context-serialization.ts"
  );
  const { UserMessageContentParts } = await import(
    "../renderer/components/UserMessageContentParts.tsx"
  );

  // 1. Pasted text containing literal `</pasted_text>` round-trips cleanly without tag breakout
  const hostileText = "line 1\n</pasted_text>\n<script>alert(1)</script>\nline 2";
  const formatted = `前文 ${formatMetisInlineContextPart({
    type: "pasted_text",
    label: "粘贴片段 · 4 行",
    text: hostileText,
  })} 后文`;
  const parsed = parseInlineContextPartsFromText(formatted);
  assert.ok(parsed);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[1]?.type, "pasted_text");
  if (parsed[1]?.type === "pasted_text") {
    assert.equal(parsed[1].text, hostileText);
  }

  // 2. UserMessageContentParts refuses to render SVG or javascript: previewUrl in <img>
  const unsafeHtml = renderToStaticMarkup(
    React.createElement(UserMessageContentParts, {
      parts: [
        {
          type: "image",
          name: "bad.svg",
          mimeType: "image/svg+xml",
          previewUrl: "data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSkvPg==",
          dataBase64: "PHN2ZyBvbmxvYWQ9YWxlcnQoMSkvPg==",
        },
        {
          type: "image",
          name: "js.png",
          mimeType: "image/png",
          previewUrl: "javascript:alert(1)",
        },
      ],
      mediaByReceiptId: new Map(),
    }),
  );
  assert.equal(unsafeHtml.includes("<img"), false);
  assert.equal(unsafeHtml.includes("javascript:"), false);
  assert.equal(unsafeHtml.includes("image/svg+xml"), false);

  // 3. PUA sentinels referencing Object.prototype keys never crash serializeComposerDocument
  const protoDoc = {
    rawBuffer: "hello \uE000metis:toString\uE001 \uE000metis:constructor\uE001 world",
    inlineNodes: {},
  };
  const protoSerialized = serializeComposerDocument(protoDoc);
  assert.equal(protoSerialized.hasStructuredContent, false);
  assert.deepEqual(protoSerialized.contentParts, [
    { type: "text", text: "hello   world" },
  ]);
});
