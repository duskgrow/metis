import { parseSerializedPromptContext } from "./context-serialization";
import { formatClockTime } from "./dsh-normalizers";
import {
  accumulateUsageToTelemetry,
  applyRequestContextToTelemetry,
  extractReasoningDelta,
  extractSessionError,
  extractStreamDelta,
  extractTurnEndError,
  normalizeApprovalPayload,
  normalizeQuestionPayload,
} from "./dsh-telemetry";
import { buildSafeImageDataUrl } from "./media-attachments";
import {
  mapHostStatus,
  type CoordinatorNode,
  type CoordinatorSnapshot,
} from "./electron-ipc-types";
import { formatUserError } from "./error-messages";
import { upsertCommandReceiptMessage } from "./slash-commands";
import type {
  AssistantBlock,
  HostLifecycleState,
  HostNode,
  MessageItem,
  MessageMediaAttachment,
  SessionTelemetry,
  SystemContextNote,
  ToolCallItem,
  TurnChangeAnnouncement,
} from "./types";

export {
  extractReasoningDelta,
  extractSessionError,
  extractStreamDelta,
  extractTurnEndError,
  normalizeApprovalPayload,
  normalizeQuestionPayload,
};

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
const unwrapEvent = (entry: unknown): Rec | null =>
  !isRec(entry)
    ? null
    : isRec(entry.event)
      ? entry.event
      : isRec(entry.payload)
        ? entry.payload
        : entry;

export function deriveHostLifecycle(
  node: CoordinatorNode,
  hiddenIds: ReadonlySet<string>,
): HostLifecycleState {
  if (hiddenIds.has(node.id)) return "hidden";
  if (node.tags?.includes("ephemeral")) return "ephemeral";
  if (node.tags?.includes("discovered")) return "discovered";
  if (node.kind === "hub" && mapHostStatus(node.status) === "offline")
    return "discovered";
  return "active";
}

export function normalizeHostNodes(
  coord: CoordinatorSnapshot,
  hiddenIds: readonly string[],
  existingHosts: readonly HostNode[],
): HostNode[] {
  const hiddenSet = new Set(hiddenIds),
    prevById = new Map(existingHosts.map((h) => [h.id, h]));
  return coord.nodes.map((n) => {
    const prev = prevById.get(n.id),
      status = mapHostStatus(n.status);
    const errorMessage =
      n.status === "error" ||
      (status === "offline" && n.detail && !n.detail.startsWith("http"))
        ? formatUserError(n.detail)
        : undefined;
    return {
      id: n.id,
      name: n.name,
      isLocal: n.kind === "local-private",
      kind: n.kind,
      status,
      lifecycle: deriveHostLifecycle(n, hiddenSet),
      endpoint:
        n.baseUrl ??
        (n.kind === "local-private" ? "127.0.0.1" : (coord.hubUrl ?? "")),
      endpointUrl: n.baseUrl,
      errorMessage,
      projects: prev ? [...prev.projects] : [],
      ...(prev?.workspaceEntries && status === "online"
        ? { workspaceEntries: prev.workspaceEntries }
        : {}),
      pendingCount: n.pendingApprovals ?? prev?.pendingCount ?? 0,
      runningCount: prev?.runningCount ?? 0,
    };
  });
}

const TOOL_INPUT_PREVIEW_LIMIT = 4000;
const TOOL_OUTPUT_PREVIEW_LIMIT = 12000;

function previewJson(value: unknown, limit = 240): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value.slice(0, limit);
  try {
    return JSON.stringify(value).slice(0, limit);
  } catch {
    return String(value).slice(0, limit);
  }
}

function formatToolSummary(name: string, rawInput: unknown): string {
  let obj: Rec | null = isRec(rawInput) ? rawInput : null;
  if (!obj && typeof rawInput === "string" && rawInput.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawInput);
      if (isRec(parsed)) obj = parsed;
    } catch {
      /* ignore */
    }
  }
  if (obj) {
    const desc = str(obj.description),
      cmd = str(obj.command);
    const filePath =
      str(obj.file_path) ??
      str(obj.path) ??
      str(obj.pattern) ??
      str(obj.query) ??
      str(obj.url);
    if (desc && cmd) return `${desc} · ${cmd.slice(0, 72)}`;
    if (cmd) return cmd.slice(0, 110);
    if (filePath) return filePath.slice(0, 110);
    if (desc) return desc.slice(0, 110);
  }
  return previewJson(rawInput, 100) ?? name;
}

export function extractContentText(content: unknown): {
  text: string;
  thinking?: string;
  tools: ToolCallItem[];
  blocks: AssistantBlock[];
  mediaAttachments: MessageMediaAttachment[];
} {
  if (typeof content === "string")
    return {
      text: content,
      tools: [],
      blocks: content ? [{ kind: "text", text: content }] : [],
      mediaAttachments: [],
    };
  if (!Array.isArray(content))
    return { text: "", tools: [], blocks: [], mediaAttachments: [] };
  const textParts: string[] = [],
    thinkingParts: string[] = [],
    tools: ToolCallItem[] = [],
    blocks: AssistantBlock[] = [],
    mediaAttachments: MessageMediaAttachment[] = [];
  const pushBlock = (b: AssistantBlock): void => {
    const prev = blocks[blocks.length - 1];
    if (b.kind === "text" && prev?.kind === "text") {
      prev.text += b.text;
      return;
    }
    if (b.kind === "reasoning" && prev?.kind === "reasoning") {
      prev.text += (prev.text ? "\n" : "") + b.text;
      if (
        prev.reasoningTokens !== undefined ||
        b.reasoningTokens !== undefined
      ) {
        prev.reasoningTokens =
          (prev.reasoningTokens ?? 0) + (b.reasoningTokens ?? 0);
      }
      return;
    }
    if (b.kind === "tools" && prev?.kind === "tools") {
      prev.tools.push(...b.tools);
      return;
    }
    blocks.push(b);
  };
  for (const block of content) {
    if (typeof block === "string") {
      if (block) {
        textParts.push(block);
        pushBlock({ kind: "text", text: block });
      }
      continue;
    }
    if (!isRec(block)) continue;
    const type = str(block.type);
    if (type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
      if (block.text) pushBlock({ kind: "text", text: block.text });
    } else if (type === "reasoning" || type === "thinking") {
      const t =
        typeof block.text === "string"
          ? block.text
          : typeof block.thinking === "string"
            ? block.thinking
            : typeof block.reasoning === "string"
              ? block.reasoning
              : "";
      if (t) {
        thinkingParts.push(t);
        pushBlock({ kind: "reasoning", text: t });
      }
    } else if (
      type === "tool-call" ||
      type === "tool_use" ||
      type === "toolCall"
    ) {
      const id =
          str(block.id) ??
          str(block.callId) ??
          str(block.toolCallId) ??
          `tc-${tools.length + 1}`,
        name = str(block.name) ?? str(block.toolName) ?? "tool";
      const rawIn = block.input !== undefined ? block.input : block.arguments;
      const tc: ToolCallItem = {
        id,
        name,
        summary: formatToolSummary(name, rawIn),
        status: "running",
        durationMs: 0,
        inputPreview: previewJson(rawIn, TOOL_INPUT_PREVIEW_LIMIT),
      };
      tools.push(tc);
      pushBlock({ kind: "tools", tools: [{ ...tc }] });
    } else if (type === "image") {
      const att = isRec(block.attachment) ? block.attachment : undefined;
      const attachmentId = str(att?.attachmentId) ?? str(block.attachmentId);
      const mediaType =
        str(att?.mediaType) ??
        str(att?.mimeType) ??
        str(att?.media_type) ??
        str(block.mediaType) ??
        str(block.mimeType) ??
        str(block.media_type) ??
        "image/png";
      const bytes = num(att?.bytes) ?? num(block.bytes);
      const width = num(att?.width) ?? num(block.width);
      const height = num(att?.height) ?? num(block.height);
      const name =
        str(att?.name) ??
        str(att?.filename) ??
        str(block.name) ??
        str(block.filename);
      const rawOrig = isRec(att?.originalDimensions)
        ? att.originalDimensions
        : isRec(block.originalDimensions)
          ? block.originalDimensions
          : null;
      const origW = rawOrig ? num(rawOrig.width) : undefined;
      const origH = rawOrig ? num(rawOrig.height) : undefined;
      const rawData =
        typeof block.data === "string" && block.data.trim().length > 0
          ? block.data.trim()
          : typeof att?.data === "string" && att.data.trim().length > 0
            ? att.data.trim()
            : undefined;
      const dataUrl = buildSafeImageDataUrl(rawData, mediaType);
      mediaAttachments.push({
        id: attachmentId ?? `img-${mediaAttachments.length + 1}`,
        kind: "image",
        mediaType,
        ...(name ? { name } : {}),
        ...(bytes !== undefined ? { bytes } : {}),
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(origW !== undefined && origH !== undefined
          ? { originalDimensions: { width: origW, height: origH } }
          : {}),
        ...(attachmentId ? { attachmentId } : {}),
        ...(dataUrl ? { dataUrl } : {}),
      });
    } else if (type === "file") {
      const att = isRec(block.attachment) ? block.attachment : undefined;
      const attachmentId =
        str(att?.attachmentId) ??
        str(att?.receiptId) ??
        str(block.attachmentId) ??
        str(block.receiptId);
      const name =
        str(att?.name) ??
        str(att?.filename) ??
        str(block.name) ??
        str(block.filename) ??
        "文件";
      const bytes = num(att?.bytes) ?? num(block.bytes);
      const mediaType =
        str(att?.mediaType) ??
        str(att?.mimeType) ??
        str(att?.media_type) ??
        str(block.mediaType) ??
        str(block.mimeType) ??
        str(block.media_type);
      mediaAttachments.push({
        id: attachmentId ?? `file-${mediaAttachments.length + 1}`,
        kind: "file",
        ...(mediaType ? { mediaType } : {}),
        ...(name ? { name } : {}),
        ...(bytes !== undefined ? { bytes } : {}),
        ...(attachmentId ? { attachmentId } : {}),
      });
    }
  }
  const thinking =
    thinkingParts.length > 0 ? thinkingParts.join("\n") : undefined;
  return {
    text: textParts.join(""),
    ...(thinking ? { thinking } : {}),
    tools,
    blocks,
    mediaAttachments,
  };
}

export function cloneBlocks(
  blocks?: readonly AssistantBlock[],
): AssistantBlock[] {
  if (!blocks || blocks.length === 0) return [];
  return blocks.map((b) =>
    b.kind === "tools"
      ? { kind: "tools", tools: b.tools.map((t) => ({ ...t })) }
      : b.kind === "system_context"
        ? { kind: "system_context", note: { ...b.note } }
        : { ...b },
  );
}

export function ensureBlocks(msg: MessageItem): AssistantBlock[] {
  if (msg.blocks && msg.blocks.length > 0) return cloneBlocks(msg.blocks);
  const out: AssistantBlock[] = [];
  if (msg.thinking) out.push({ kind: "reasoning", text: msg.thinking });
  const tools = msg.toolCalls ?? msg.tools ?? [];
  if (tools.length > 0)
    out.push({ kind: "tools", tools: tools.map((t) => ({ ...t })) });
  if (msg.content) out.push({ kind: "text", text: msg.content });
  return out;
}

function parseValidInt(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isInteger(v)) return v;
  if (typeof v === "string" && /^-?\d+$/.test(v.trim())) {
    const n = Number(v.trim());
    if (Number.isSafeInteger(n)) return n;
  }
  return undefined;
}

function extractToolOutputText(
  rawOut: unknown,
  limit = TOOL_OUTPUT_PREVIEW_LIMIT,
): string | undefined {
  if (rawOut === undefined || rawOut === null) return undefined;
  if (typeof rawOut === "string") return rawOut;
  if (Array.isArray(rawOut)) {
    const pieces: Array<{
      readonly text: string;
      readonly isTextBlock: boolean;
    }> = [];
    for (const block of rawOut) {
      if (typeof block === "string") {
        if (block.length > 0) pieces.push({ text: block, isTextBlock: true });
        continue;
      }
      if (!isRec(block)) {
        const j = previewJson(block, limit);
        if (j) pieces.push({ text: j, isTextBlock: false });
        continue;
      }
      const type = str(block.type);
      if (type === "text" && typeof block.text === "string") {
        if (block.text.length > 0) {
          pieces.push({ text: block.text, isTextBlock: true });
        }
      } else if (type === "image" || type === "image_url") {
        const mime =
          str(block.mimeType) ?? str(block.mediaType) ?? str(block.media_type);
        pieces.push({
          text: mime ? `[image: ${mime}]` : "[image]",
          isTextBlock: false,
        });
      } else if (typeof block.text === "string" && block.text.length > 0) {
        pieces.push({ text: block.text, isTextBlock: true });
      } else {
        const j = previewJson(block, limit);
        if (j) pieces.push({ text: j, isTextBlock: false });
      }
    }
    if (pieces.length === 0) return undefined;
    let out = "";
    for (let i = 0; i < pieces.length; i += 1) {
      const cur = pieces[i]!;
      const prev = i > 0 ? pieces[i - 1] : undefined;
      if (prev) {
        const sep =
          prev.isTextBlock && cur.isTextBlock
            ? ""
            : prev.text.endsWith("\n")
              ? ""
              : "\n";
        out += sep;
      }
      out += cur.text;
    }
    return out;
  }
  return previewJson(rawOut, limit);
}

function extractToolErrorText(err: unknown): string | undefined {
  if (typeof err === "string") return str(err);
  if (!isRec(err)) return undefined;
  return (
    str(err.reason) ??
    str(err.message) ??
    str(err.name) ??
    previewJson(err, TOOL_OUTPUT_PREVIEW_LIMIT)
  );
}

function extractExitCode(
  data: Rec,
  msg: Rec | null,
  status: ToolCallItem["status"],
  outputText: string | undefined,
): number | undefined {
  const dataMeta = isRec(data.meta) ? data.meta : null;
  const msgMeta = msg && isRec(msg.meta) ? msg.meta : null;
  const explicit =
    parseValidInt(data.exitCode) ??
    parseValidInt(data.exit_code) ??
    (dataMeta
      ? (parseValidInt(dataMeta.exitCode) ?? parseValidInt(dataMeta.exit_code))
      : undefined) ??
    (msg
      ? (parseValidInt(msg.exitCode) ?? parseValidInt(msg.exit_code))
      : undefined) ??
    (msgMeta
      ? (parseValidInt(msgMeta.exitCode) ?? parseValidInt(msgMeta.exit_code))
      : undefined);
  if (explicit !== undefined) return explicit;
  if (status !== "error" || !outputText) return undefined;
  const m = /exit(?:ed with)? code[:\s]+(-?\d+)/i.exec(outputText);
  if (!m?.[1]) return undefined;
  const parsed = Number(m[1]);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function withToolResultPatch(
  item: ToolCallItem,
  status: ToolCallItem["status"],
  outputPreview: string | undefined,
  dur: number | undefined,
  exitCode: number | undefined,
): ToolCallItem {
  return {
    ...item,
    status,
    ...(outputPreview !== undefined ? { outputPreview } : {}),
    ...(dur !== undefined ? { durationMs: Math.max(0, Math.round(dur)) } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
  };
}

function patchToolBlocks(
  blocks: AssistantBlock[] | undefined,
  callId: string | undefined,
  status: ToolCallItem["status"],
  outputPreview: string | undefined,
  dur: number | undefined,
  exitCode: number | undefined,
): void {
  if (!blocks) return;
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const blk = blocks[i];
    if (!blk || blk.kind !== "tools") continue;
    const hitIdx = callId
      ? blk.tools.findIndex((t) => t.id === callId)
      : blk.tools.length - 1;
    const bHit = hitIdx >= 0 ? blk.tools[hitIdx] : undefined;
    if (bHit) {
      blk.tools[hitIdx] = withToolResultPatch(
        bHit,
        status,
        outputPreview,
        dur,
        exitCode,
      );
      if (!callId) break;
    }
  }
}

export interface ToolResultApplyOptions {
  readonly callStartTimes?: ReadonlyMap<string, number>;
  readonly fallbackStartTime?: number;
  readonly resultTime?: number;
}

export function settleRunningTools(messages: MessageItem[]): void {
  const settleBlocks = (blocks?: AssistantBlock[]): void => {
    if (!blocks) return;
    for (const blk of blocks) {
      if (blk.kind !== "tools") continue;
      for (const tc of blk.tools) {
        if (tc.status === "running") tc.status = "done";
      }
    }
  };
  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    const list = msg.toolCalls ?? msg.tools;
    if (list) {
      for (const tc of list) {
        if (tc.status === "running") tc.status = "done";
      }
      if (msg.tools && msg.toolCalls) {
        msg.tools = msg.toolCalls.map((t) => ({ ...t }));
      }
    }
    settleBlocks(msg.blocks);
    settleBlocks(msg.committedBlocks);
  }
}

function isNonAppendSurfaceEvent(ev: Rec): boolean {
  const op = ev.surfaceOp;
  if (op === undefined || op === "append") return false;
  return true;
}

export function applyToolResultToMessages(
  messages: MessageItem[],
  entry: unknown,
  opts?: ToolResultApplyOptions,
): boolean {
  const ev = unwrapEvent(entry);
  if (!ev) return false;
  if (isNonAppendSurfaceEvent(ev)) return false;
  const kind = str(ev.type) ?? str(ev.kind) ?? "";
  if (kind !== "tool/result" && kind !== "tool_result") return false;
  const data = isRec(ev.data) ? ev.data : ev;
  const toolMsg = isRec(data.message) ? data.message : null;
  const callId =
    str(toolMsg?.toolCallId) ??
    str(isRec(toolMsg?.source) ? toolMsg.source.callId : undefined) ??
    str(data.toolCallId) ??
    str(data.callId) ??
    str(data.id);
  const rawOut =
    toolMsg?.content !== undefined
      ? toolMsg.content
      : data.content !== undefined
        ? data.content
        : data.result !== undefined
          ? data.result
          : data.output;
  const extractedRaw = extractToolOutputText(rawOut, TOOL_OUTPUT_PREVIEW_LIMIT);
  const errorText =
    extractToolErrorText(data.error) ?? extractToolErrorText(toolMsg?.error);
  const extracted =
    extractedRaw && extractedRaw.length > 0 ? extractedRaw : errorText;
  const outputPreview = extracted
    ? extracted.slice(0, TOOL_OUTPUT_PREVIEW_LIMIT)
    : undefined;
  const isErr =
    toolMsg?.isError === true ||
    data.isError === true ||
    Boolean(data.error) ||
    Boolean(toolMsg?.error);
  const status: ToolCallItem["status"] = isErr ? "error" : "done";
  const dataMeta = isRec(data.meta) ? data.meta : null;
  let dur =
    num(data.durationMs) ??
    num(data.duration) ??
    (dataMeta
      ? (num(dataMeta.durationMs) ?? num(dataMeta.duration))
      : undefined);
  if (dur === undefined) {
    const resultTime =
      opts?.resultTime ??
      num(ev.time) ??
      (isRec(entry) ? num(entry.time) : undefined) ??
      num(data.time) ??
      num(toolMsg?.time);
    const startTime =
      (callId ? opts?.callStartTimes?.get(callId) : undefined) ??
      opts?.fallbackStartTime;
    if (resultTime !== undefined && startTime !== undefined) {
      dur = Math.max(0, resultTime - startTime);
    }
  }
  const exitCode = extractExitCode(
    data,
    toolMsg,
    status,
    extracted ?? errorText,
  );
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== "assistant") continue;
    const list = msg.toolCalls ?? msg.tools;
    if (!list || list.length === 0) continue;
    const hitIdx = callId
      ? list.findIndex((t) => t.id === callId)
      : list.length - 1;
    const hit = hitIdx >= 0 ? list[hitIdx] : undefined;
    if (!hit) continue;
    list[hitIdx] = withToolResultPatch(
      hit,
      status,
      outputPreview,
      dur,
      exitCode,
    );
    if (msg.tools && msg.toolCalls)
      msg.tools = msg.toolCalls.map((t) => ({ ...t }));
    patchToolBlocks(msg.blocks, callId, status, outputPreview, dur, exitCode);
    patchToolBlocks(
      msg.committedBlocks,
      callId,
      status,
      outputPreview,
      dur,
      exitCode,
    );
    return true;
  }
  return false;
}

function buildSystemContextNote(
  data: Rec,
  msgObj: Rec,
  text: string,
): SystemContextNote | null {
  const src = isRec(msgObj.source)
    ? msgObj.source
    : isRec(data.source)
      ? data.source
      : null;
  const srcKind = src ? str(src.kind) : undefined,
    form = src ? str(src.form) : undefined,
    trimmed = text.trim();
  const isReminder =
    trimmed.startsWith("<system-reminder>") &&
    trimmed.endsWith("</system-reminder>");
  if (!isReminder && !(srcKind && srcKind !== "user") && !form) return null;
  const cleanDetail = trimmed
    .replace(/^<system-reminder>\s*/i, "")
    .replace(/\s*<\/system-reminder>$/i, "")
    .trim();
  const fromMatch = /Instructions from:\s*([^\n]+)/i.exec(cleanDetail);
  let label = "运行环境";
  if (form === "notice" && src && str(src.summary))
    label = `系统提示 · ${str(src.summary)}`;
  else if (fromMatch?.[1]) label = `工作区指令 · ${fromMatch[1].trim()}`;
  else if (form === "instructions") label = "工作区指令";
  else if (form === "catalog") label = "工具与技能";
  else if (
    form === "snapshot" &&
    src &&
    Array.isArray(src.sections) &&
    src.sections.length > 0
  ) {
    const names = src.sections
      .map((s) => (isRec(s) ? str(s.name) : undefined))
      .filter((x): x is string => Boolean(x));
    label =
      names.length > 0
        ? `运行时上下文 · ${names.slice(0, 3).join(" / ")}${names.length > 3 ? ` 等 ${names.length} 项` : ""}`
        : `运行时上下文 · ${src.sections.length} 项`;
  } else if (srcKind && srcKind !== "runtime-context")
    label = `上下文 · ${srcKind}`;
  return { label, detail: cleanDetail || trimmed, ...(form ? { form } : {}) };
}

function collectMergedIds(
  ...sources: Array<MessageItem | undefined>
): string[] {
  const seen = new Set<string>();
  for (const s of sources) {
    if (!s) continue;
    if (s.mergedIds) {
      for (const id of s.mergedIds) {
        if (id && !id.startsWith("stream-")) seen.add(id);
      }
    }
    if (s.id && !s.id.startsWith("stream-")) seen.add(s.id);
  }
  return [...seen];
}

function hasMergedWireId(
  target: MessageItem,
  wireId: string | undefined,
): boolean {
  if (!wireId || wireId.startsWith("stream-")) return false;
  return target.id === wireId || Boolean(target.mergedIds?.includes(wireId));
}

export function absorbLeadingSystemContext(
  list: MessageItem[],
  assistant: MessageItem,
): void {
  let start = list.length;
  while (start > 0) {
    const item = list[start - 1];
    if (
      item &&
      item.role === "assistant" &&
      !item.receipt &&
      item.systemContext != null
    ) {
      start -= 1;
    } else {
      break;
    }
  }
  if (start === list.length) return;
  const leading = list.splice(start);
  const leadingBlocks: AssistantBlock[] = leading.map((item) => ({
    kind: "system_context",
    note: { ...item.systemContext! },
  }));
  const existingBlocks = assistant.blocks
    ? cloneBlocks(assistant.blocks)
    : ensureBlocks(assistant);
  assistant.blocks = [...leadingBlocks, ...existingBlocks];
  if (assistant.committedBlocks) {
    assistant.committedBlocks = [
      ...cloneBlocks(leadingBlocks),
      ...cloneBlocks(assistant.committedBlocks),
    ];
  }
  const first = leading[0];
  if (first && (!assistant.renderKey || assistant.renderKey === assistant.id)) {
    assistant.renderKey = first.renderKey ?? first.id;
  }
  for (const item of leading) {
    if (item.seq > assistant.seq) assistant.seq = item.seq;
  }
  assistant.mergedIds = collectMergedIds(...leading, assistant);
}

export function mergeAssistantMessageIntoList(
  list: MessageItem[],
  msg: MessageItem,
): void {
  const last = list[list.length - 1];
  const lastIsAssistantTurn = Boolean(
    last && last.role === "assistant" && !last.receipt && !last.systemContext,
  );
  if (msg.systemContext && lastIsAssistantTurn && last) {
    if (hasMergedWireId(last, msg.id)) return;
    const baseCommitted = last.committedBlocks
      ? cloneBlocks(last.committedBlocks)
      : last.streaming
        ? []
        : ensureBlocks(last);
    const hasPendingStreaming = Boolean(
      last.blocks &&
      last.blocks.length > baseCommitted.length &&
      last.blocks
        .slice(baseCommitted.length)
        .some((b) => b.kind !== "system_context"),
    );
    const ctxBlock: AssistantBlock = {
      kind: "system_context",
      note: { ...msg.systemContext },
    };
    const nextCommitted: AssistantBlock[] = hasPendingStreaming
      ? baseCommitted
      : [...baseCommitted, ctxBlock];
    const nextBlocks: AssistantBlock[] = hasPendingStreaming
      ? [
          ...cloneBlocks(last.blocks!),
          { kind: "system_context", note: { ...msg.systemContext } },
        ]
      : cloneBlocks(nextCommitted);
    list[list.length - 1] = {
      ...last,
      renderKey: last.renderKey ?? last.id,
      mergedIds: collectMergedIds(last, msg),
      seq: Math.max(last.seq, msg.seq),
      blocks: nextBlocks,
      committedBlocks: nextCommitted,
      timestamp: last.timestamp || msg.timestamp,
      createdAt: last.createdAt ?? msg.createdAt,
    };
    return;
  }
  if (
    msg.role === "assistant" &&
    !msg.receipt &&
    !msg.systemContext &&
    lastIsAssistantTurn &&
    last
  ) {
    if (hasMergedWireId(last, msg.id)) return;
    const baseBlocks = last.committedBlocks
      ? cloneBlocks(last.committedBlocks)
      : last.streaming
        ? []
        : ensureBlocks(last);
    const pendingContextBlocks: AssistantBlock[] =
      last.blocks && last.blocks.length > baseBlocks.length
        ? cloneBlocks(
            last.blocks
              .slice(baseBlocks.length)
              .filter((b) => b.kind === "system_context"),
          )
        : [];
    const mergedBlocks = [...baseBlocks];
    for (const blk of ensureBlocks(msg)) {
      const prev = mergedBlocks[mergedBlocks.length - 1];
      if (blk.kind === "tools" && prev?.kind === "tools") {
        for (const tc of blk.tools) {
          const i = prev.tools.findIndex((t) => t.id === tc.id);
          if (i >= 0) {
            const existingTool = prev.tools[i]!;
            const preserveSettled =
              existingTool.status !== "running" && tc.status === "running";
            prev.tools[i] = preserveSettled
              ? {
                  ...tc,
                  status: existingTool.status,
                  durationMs: existingTool.durationMs,
                  ...(existingTool.outputPreview !== undefined
                    ? { outputPreview: existingTool.outputPreview }
                    : {}),
                  ...(existingTool.exitCode !== undefined
                    ? { exitCode: existingTool.exitCode }
                    : {}),
                }
              : { ...existingTool, ...tc };
          } else prev.tools.push({ ...tc });
        }
      } else if (blk.kind === "text" && prev?.kind === "text")
        prev.text =
          prev.text && blk.text
            ? `${prev.text}\n\n${blk.text}`
            : prev.text || blk.text;
      else if (blk.kind === "reasoning" && prev?.kind === "reasoning") {
        prev.text =
          prev.text && blk.text
            ? `${prev.text}\n${blk.text}`
            : prev.text || blk.text;
        if (
          prev.reasoningTokens !== undefined ||
          blk.reasoningTokens !== undefined
        ) {
          prev.reasoningTokens =
            (prev.reasoningTokens ?? 0) + (blk.reasoningTokens ?? 0);
        }
      } else mergedBlocks.push(blk);
    }
    for (const ctxBlk of pendingContextBlocks) mergedBlocks.push(ctxBlk);
    const allTools: ToolCallItem[] = [];
    for (const b of mergedBlocks)
      if (b.kind === "tools") allTools.push(...b.tools);
    const allText = mergedBlocks
      .filter((b): b is { kind: "text"; text: string } => b.kind === "text")
      .map((b) => b.text)
      .join("\n\n");
    const allThinking =
      mergedBlocks
        .filter(
          (b): b is Extract<AssistantBlock, { kind: "reasoning" }> =>
            b.kind === "reasoning",
        )
        .map((b) => b.text)
        .join("\n") || undefined;
    list[list.length - 1] = {
      ...last,
      id: msg.id || last.id,
      renderKey: last.renderKey ?? last.id,
      mergedIds: collectMergedIds(last, msg),
      seq: Math.max(last.seq, msg.seq),
      content: allText,
      ...(allThinking ? { thinking: allThinking } : {}),
      blocks: mergedBlocks,
      committedBlocks: cloneBlocks(mergedBlocks),
      timestamp: msg.timestamp || last.timestamp,
      createdAt: msg.createdAt ?? last.createdAt,
      startedAt: last.startedAt ?? msg.startedAt,
      elapsedMs: msg.elapsedMs ?? last.elapsedMs,
      streaming: msg.streaming ?? false,
      ...(msg.turnChangesSeq !== undefined
        ? { turnChangesSeq: msg.turnChangesSeq }
        : {}),
      ...(msg.turnNumber !== undefined ? { turnNumber: msg.turnNumber } : {}),
      ...(allTools.length > 0
        ? {
            tools: allTools.map((t) => ({ ...t })),
            toolCalls: allTools.map((t) => ({ ...t })),
          }
        : {}),
      ...(last.mediaAttachments || msg.mediaAttachments
        ? {
            mediaAttachments: [
              ...(last.mediaAttachments ?? []),
              ...(msg.mediaAttachments ?? []),
            ],
          }
        : {}),
    };
    return;
  }
  if (msg.role === "assistant" && !msg.receipt && !msg.systemContext) {
    const next: MessageItem = {
      ...msg,
      renderKey: msg.renderKey ?? msg.id,
      mergedIds: collectMergedIds(msg),
      ...(!msg.streaming
        ? { committedBlocks: cloneBlocks(ensureBlocks(msg)) }
        : {}),
    };
    absorbLeadingSystemContext(list, next);
    list.push(next);
    return;
  }
  list.push(msg);
}

export function normalizeWireEventMessage(
  entry: unknown,
  fallbackSeq: number,
): MessageItem | null {
  const ev = unwrapEvent(entry);
  if (!isRec(entry) || !ev) return null;
  if (isNonAppendSurfaceEvent(ev)) return null;
  const kind = str(ev.type) ?? str(ev.kind) ?? "",
    data = isRec(ev.data) ? ev.data : ev;
  const msgObj = isRec(data.message)
    ? data.message
    : isRec(ev.message)
      ? ev.message
      : data;
  const role: "user" | "assistant" | null =
    kind === "user/message"
      ? "user"
      : kind === "assistant/message"
        ? "assistant"
        : str(msgObj.role) === "user" || str(ev.role) === "user"
          ? "user"
          : str(msgObj.role) === "assistant" || str(ev.role) === "assistant"
            ? "assistant"
            : null;
  if (!role) return null;
  const { text, thinking, tools, blocks, mediaAttachments } = extractContentText(
    msgObj.content ?? data.content ?? ev.content ?? data.text ?? ev.text,
  );
  if (!text && !thinking && tools.length === 0 && mediaAttachments.length === 0)
    return null;
  if (role === "assistant") {
    const usage = isRec(data.usage)
      ? data.usage
      : isRec(msgObj.usage)
        ? msgObj.usage
        : isRec(ev.usage)
          ? ev.usage
          : null;
    const reasoningTokens = usage ? num(usage.reasoningTokens) : undefined;
    if (reasoningTokens !== undefined && reasoningTokens > 0) {
      for (let i = blocks.length - 1; i >= 0; i -= 1) {
        const blk = blocks[i];
        if (blk?.kind === "reasoning") {
          blk.reasoningTokens = Math.round(reasoningTokens);
          break;
        }
      }
    }
  }
  const seq = num(ev.seq) ?? num(entry.seq) ?? fallbackSeq,
    id = str(msgObj.id) ?? str(ev.id) ?? str(entry.id) ?? `msg-${seq}`;
  const rawTime =
    ev.time ??
    entry.time ??
    entry.timestamp ??
    ev.timestamp ??
    data.timestamp ??
    msgObj.timestamp;
  const createdAt =
      typeof rawTime === "number" && Number.isFinite(rawTime)
        ? rawTime
        : undefined,
    timestamp = formatClockTime(rawTime) || "";
  if (role === "user") {
    const sysNote =
      mediaAttachments.length === 0
        ? buildSystemContextNote(data, msgObj, text)
        : null;
    if (sysNote)
      return {
        id,
        seq,
        role: "assistant",
        content: "",
        systemContext: sysNote,
        timestamp,
        ...(createdAt ? { createdAt } : {}),
      };
    const parsed = parseSerializedPromptContext(text);
    return {
      id,
      seq,
      role: "user",
      content: parsed.text,
      ...(parsed.attachments.length > 0
        ? { attachments: parsed.attachments }
        : {}),
      ...(mediaAttachments.length > 0 ? { mediaAttachments } : {}),
      timestamp,
      ...(createdAt ? { createdAt } : {}),
    };
  }
  return {
    id,
    seq,
    role,
    content: text,
    ...(thinking ? { thinking } : {}),
    ...(role === "assistant" && blocks.length > 0 ? { blocks } : {}),
    ...(mediaAttachments.length > 0 ? { mediaAttachments } : {}),
    timestamp,
    ...(createdAt ? { createdAt } : {}),
    ...(tools.length > 0
      ? { tools, toolCalls: tools.map((t) => ({ ...t })) }
      : {}),
  };
}

export function stampTurnChangesOnAssistant(
  list: MessageItem[],
  seq: number,
  turn: number,
): boolean {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (m && m.role === "assistant" && !m.receipt && !m.systemContext) {
      m.turnChangesSeq = seq;
      m.turnNumber = turn;
      return true;
    }
  }
  return false;
}

export function extractTurnChanges(
  rawEvents: readonly unknown[],
): TurnChangeAnnouncement[] {
  const byTurn = new Map<number, number>();
  for (const item of rawEvents) {
    const ev = unwrapEvent(item);
    if (!ev) continue;
    const kind = str(ev.type) ?? str(ev.kind) ?? "";
    if (kind !== "workspace/changes") continue;
    const data = isRec(ev.data) ? ev.data : ev;
    const seq =
      num(ev.seq) ?? (isRec(item) ? num(item.seq) : undefined) ?? num(data.seq);
    const turn = num(data.turn) ?? num(ev.turn);
    if (seq === undefined || turn === undefined) continue;
    const prev = byTurn.get(turn);
    if (prev === undefined || seq >= prev) byTurn.set(turn, seq);
  }
  return [...byTurn.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([turn, seq]) => ({ seq, turn }));
}

export interface CommandRunInfo {
  readonly commandId: string;
  readonly name: string;
  readonly args?: string;
  readonly time?: number;
}

export function extractCommandRunInfo(entry: unknown): CommandRunInfo | null {
  const ev = unwrapEvent(entry);
  if (!ev) return null;
  if (isNonAppendSurfaceEvent(ev)) return null;
  const kind = str(ev.type) ?? str(ev.kind) ?? "";
  if (kind !== "command/run") return null;
  const data = isRec(ev.data) ? ev.data : ev;
  const commandId = str(data.commandId) ?? str(ev.commandId);
  const rawName = str(data.name) ?? str(ev.name);
  if (!commandId || !rawName) return null;
  const name = rawName.replace(/^\/+/, "").trim();
  if (!name) return null;
  const rawArgs =
    typeof data.args === "string"
      ? data.args.trim()
      : typeof ev.args === "string"
        ? ev.args.trim()
        : undefined;
  const time =
    num(ev.time) ??
    (isRec(entry) ? num(entry.time) : undefined) ??
    num(data.time);
  return {
    commandId,
    name,
    ...(rawArgs ? { args: rawArgs } : {}),
    ...(time !== undefined ? { time } : {}),
  };
}

export function normalizeCommandDoneEvent(
  entry: unknown,
  fallbackSeq: number,
  runInfo?: CommandRunInfo,
  hostLabel = "",
  cwd?: string,
): MessageItem | null {
  const ev = unwrapEvent(entry);
  if (!ev) return null;
  if (isNonAppendSurfaceEvent(ev)) return null;
  const kind = str(ev.type) ?? str(ev.kind) ?? "";
  if (kind !== "command/done") return null;
  const data = isRec(ev.data) ? ev.data : ev;
  const commandId = str(data.commandId) ?? str(ev.commandId) ?? runInfo?.commandId;
  const doneKind: "success" | "error" =
    str(data.kind) === "error" || str(ev.kind) === "error"
      ? "error"
      : "success";
  const text =
    typeof data.text === "string"
      ? data.text.trim()
      : typeof ev.text === "string"
        ? ev.text.trim()
        : "";
  const commandName = runInfo?.name?.replace(/^\/+/, "").trim() || undefined;
  const commandLine = commandName
    ? runInfo?.args
      ? `/${commandName} ${runInfo.args}`
      : `/${commandName}`
    : undefined;
  const title = commandName ? `/${commandName}` : "命令执行";
  const detail =
    text ||
    (doneKind === "error"
      ? "命令执行失败"
      : commandLine
        ? `已执行 ${commandLine}`
        : "命令执行完成");
  const seq =
    num(ev.seq) ?? (isRec(entry) ? num(entry.seq) : undefined) ?? fallbackSeq;
  const rawTime =
    ev.time ??
    (isRec(entry) ? entry.time : undefined) ??
    (isRec(entry) ? entry.timestamp : undefined) ??
    ev.timestamp ??
    data.timestamp ??
    runInfo?.time;
  const createdAt =
    typeof rawTime === "number" && Number.isFinite(rawTime)
      ? rawTime
      : undefined;
  const timestamp = formatClockTime(rawTime) || "";
  return {
    id: commandId ? `cmd-${commandId}` : `cmd-${seq}`,
    seq,
    role: "assistant",
    content: detail,
    timestamp,
    ...(createdAt !== undefined ? { createdAt } : {}),
    receipt: {
      kind: "command",
      decision: doneKind,
      status: doneKind,
      title,
      detail,
      hostLabel,
      ...(cwd ? { cwd } : {}),
      ...(commandId ? { commandId } : {}),
      ...(commandName ? { commandName } : {}),
      ...(commandLine ? { commandLine } : {}),
    },
  };
}

export function extractOpenTurnStart(raw: unknown): number | undefined {
  const rec = isRec(raw) ? raw : {};
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(rec.records)
      ? rec.records
      : Array.isArray(rec.events)
        ? rec.events
        : Array.isArray(rec.messages)
          ? rec.messages
          : [];
  let openStart: number | undefined;
  for (const item of list) {
    const ev = unwrapEvent(item);
    if (!ev) continue;
    const kind = str(ev.type) ?? str(ev.kind) ?? "";
    if (kind === "turn/start") {
      openStart = num(ev.time) ?? (isRec(item) ? num(item.time) : undefined);
    } else if (kind === "turn/end") {
      openStart = undefined;
    }
  }
  return openStart;
}

export function normalizeChatHistory(
  raw: unknown,
  telemetry?: SessionTelemetry,
  opts?: { readonly isRunning?: boolean },
): MessageItem[] {
  const rec = isRec(raw) ? raw : {};
  const list = Array.isArray(raw)
    ? raw
    : Array.isArray(rec.records)
      ? rec.records
      : Array.isArray(rec.events)
        ? rec.events
        : Array.isArray(rec.messages)
          ? rec.messages
          : [];
  const out: MessageItem[] = [];
  const toolCallTimes = new Map<string, number>();
  const commandRuns = new Map<string, CommandRunInfo>();
  let seq = 1,
    turnStart: number | undefined,
    lastAssistantTime: number | undefined;
  for (const item of list) {
    const ev = unwrapEvent(item),
      kind = ev ? (str(ev.type) ?? str(ev.kind) ?? "") : "";
    if (kind === "command/run") {
      const runInfo = extractCommandRunInfo(item);
      if (runInfo) commandRuns.set(runInfo.commandId, runInfo);
      continue;
    }
    if (kind === "command/done") {
      const evData = ev && isRec(ev.data) ? ev.data : ev;
      const cmdId = evData ? (str(evData.commandId) ?? str(ev?.commandId)) : undefined;
      const runInfo = cmdId ? commandRuns.get(cmdId) : undefined;
      if (cmdId) commandRuns.delete(cmdId);
      const cmdMsg = normalizeCommandDoneEvent(
        item,
        seq,
        runInfo,
        telemetry?.hostName ?? "",
      );
      if (cmdMsg) {
        upsertCommandReceiptMessage(out, cmdMsg);
        seq = Math.max(seq + 1, cmdMsg.seq + 1);
      }
      continue;
    }
    if (kind === "turn/start") {
      turnStart = num(ev?.time) ?? (isRec(item) ? num(item.time) : undefined);
      continue;
    }
    if (kind === "request/context" && telemetry && ev) {
      applyRequestContextToTelemetry(telemetry, ev.data ?? ev);
      continue;
    }
    if (kind === "workspace/changes" && ev) {
      const data = isRec(ev.data) ? ev.data : ev;
      const evSeq =
        num(ev.seq) ??
        (isRec(item) ? num(item.seq) : undefined) ??
        num(data.seq);
      const turn = num(data.turn) ?? num(ev.turn);
      if (evSeq !== undefined && turn !== undefined) {
        stampTurnChangesOnAssistant(out, evSeq, turn);
        seq = Math.max(seq + 1, evSeq + 1);
      }
      continue;
    }
    if (
      applyToolResultToMessages(out, item, {
        callStartTimes: toolCallTimes,
        fallbackStartTime: lastAssistantTime,
      })
    )
      continue;
    if (kind === "turn/end") {
      settleRunningTools(out);
      const endTime = num(ev?.time);
      if (turnStart !== undefined && endTime !== undefined) {
        for (let i = out.length - 1; i >= 0; i -= 1) {
          const m = out[i];
          if (m && m.role === "assistant" && !m.receipt && !m.systemContext) {
            m.elapsedMs = Math.max(0, Math.round(endTime - turnStart));
            break;
          }
        }
      }
      turnStart = undefined;
    }
    const turnErr = extractTurnEndError(item);
    if (turnErr) {
      const errSeq =
        num(ev?.seq) ?? (isRec(item) ? num(item.seq) : undefined) ?? seq;
      out.push({
        id: `err-${errSeq}`,
        seq: errSeq,
        role: "assistant",
        content: `执行失败：${turnErr}`,
        timestamp: formatClockTime(
          ev?.time ?? (isRec(item) ? item.timestamp : undefined),
        ),
      });
      seq = Math.max(seq + 1, errSeq + 1);
      continue;
    }
    if (kind === "assistant/message" && telemetry && ev) {
      const d = isRec(ev.data) ? ev.data : ev;
      if (isRec(d.usage)) accumulateUsageToTelemetry(telemetry, d.usage);
    }
    const msg = normalizeWireEventMessage(item, seq);
    if (msg) {
      if (msg.role === "assistant") {
        const msgTime =
          num(ev?.time) ??
          (isRec(item) ? num(item.time) : undefined) ??
          msg.createdAt;
        if (msgTime !== undefined) {
          lastAssistantTime = msgTime;
          for (const tc of msg.toolCalls ?? msg.tools ?? []) {
            if (tc.id) toolCallTimes.set(tc.id, msgTime);
          }
        }
        if (
          turnStart !== undefined &&
          !msg.receipt &&
          !msg.systemContext &&
          msg.startedAt === undefined
        ) {
          msg.startedAt = turnStart;
        }
        mergeAssistantMessageIntoList(out, msg);
      } else out.push(msg);
      seq = Math.max(seq + 1, msg.seq + 1);
    }
  }
  if (turnStart !== undefined) {
    for (let i = out.length - 1; i >= 0; i -= 1) {
      const m = out[i];
      if (!m || m.receipt) continue;
      if (m.role === "user" || m.systemContext) break;
      if (m.role === "assistant" && m.elapsedMs === undefined) {
        m.startedAt = turnStart;
        break;
      }
    }
  }
  if (!opts?.isRunning) settleRunningTools(out);
  return out;
}
