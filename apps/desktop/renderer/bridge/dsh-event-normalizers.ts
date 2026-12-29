import {
  isBareMetisWorkToolName,
  isLazyMcpToolName,
  isMetisWorkMcpServer,
  isSubagentDelegationToolName,
  mergeSubagentToolViewPayload,
  parseExecutionContextEnvelopes,
  parseMetisCommandCategory,
  parseMetisPromptContentParts,
  unwrapMetisUserMessageEnvelope,
  type MetisPromptContentPart,
  type ParsedExecutionContextEnvelope,
} from "@metis/protocol/runtime";
import {
  expandInlineContextTagsInContentParts,
  parseInlineContextPartsFromText,
  parseSerializedPromptContext,
} from "./context-serialization";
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
import {
  classifySlashCommandCategory,
  enrichToolCallFields,
} from "./tool-call-classifier";
import {
  resolveWorkToolActionVerb,
  resolveWorkToolDisplaySubtitle,
} from "./tool-display-utils";
import {
  earliestValidTimestamp,
  mergeSyntheticSubagentCardIntoRealTool,
  settlePriorNonSubagentTools,
  settleRunningToolTree,
  type SettleRunningToolTreeOptions,
} from "./tool-settlement";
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
export const TOOL_OUTPUT_TAIL_MAX_BYTES = 32 * 1024;

/**
 * Append a text chunk onto an existing UTF-8 tail buffer while strictly keeping
 * total UTF-8 byte length <= `maxBytes` without splitting surrogate pairs.
 * Preserves ANSI escape sequences verbatim.
 */
export function appendBoundedUtf8Tail(
  previous: string | undefined,
  chunk: string,
  maxBytes = TOOL_OUTPUT_TAIL_MAX_BYTES,
): { readonly text: string; readonly truncated: boolean } {
  const combined = previous ? `${previous}${chunk}` : chunk;
  if (maxBytes <= 0) return { text: "", truncated: combined.length > 0 };
  // Fast path: worst-case UTF-8 expansion is 3 bytes per UTF-16 code unit.
  if (combined.length * 3 <= maxBytes) {
    return { text: combined, truncated: false };
  }
  let bytes = 0;
  let startIdx = combined.length;
  for (let i = combined.length - 1; i >= 0; i -= 1) {
    const code = combined.charCodeAt(i);
    let charBytes: number;
    let step = 1;
    if (code >= 0xdc00 && code <= 0xdfff && i > 0) {
      const prevCode = combined.charCodeAt(i - 1);
      if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
        charBytes = 4;
        step = 2;
      } else {
        charBytes = 3;
      }
    } else if (code <= 0x7f) {
      charBytes = 1;
    } else if (code <= 0x7ff) {
      charBytes = 2;
    } else {
      charBytes = 3;
    }
    if (bytes + charBytes > maxBytes) {
      return { text: combined.slice(startIdx), truncated: true };
    }
    bytes += charBytes;
    startIdx = i - (step - 1);
    if (step === 2) i -= 1;
  }
  return { text: combined, truncated: false };
}

function previewJson(value: unknown, limit = 240): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value.slice(0, limit);
  try {
    return JSON.stringify(value).slice(0, limit);
  } catch {
    return String(value).slice(0, limit);
  }
}

function formatToolSummary(
  name: string,
  rawInput: unknown,
  explicitMcpServer?: string,
): string {
  const isBuiltinBareWork =
    (!explicitMcpServer || isMetisWorkMcpServer(explicitMcpServer)) &&
    isBareMetisWorkToolName(name);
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
    const isLazy = isLazyMcpToolName(name);
    const targetObj = isLazy
      ? ((isRec(obj.Arguments)
          ? obj.Arguments
          : isRec(obj.arguments)
            ? obj.arguments
            : isRec(obj.args)
              ? obj.args
              : null) ?? obj)
      : obj;
    if (isBuiltinBareWork) {
      const verb = resolveWorkToolActionVerb(name, targetObj);
      const sub = resolveWorkToolDisplaySubtitle(name, targetObj);
      return sub ? `${verb} · ${sub.slice(0, 96)}` : verb;
    }
    const desc =
      str(targetObj.description) ??
      str(targetObj.summary) ??
      str(targetObj.title) ??
      str(obj.toolSummary) ??
      str(obj.ToolSummary) ??
      str(obj.tool_summary);
    const cmd =
      str(targetObj.command) ??
      str(targetObj.cmd) ??
      str(targetObj.CommandLine);
    const filePath =
      str(targetObj.file_path) ??
      str(targetObj.path) ??
      str(targetObj.pattern) ??
      str(targetObj.query) ??
      str(targetObj.url);
    if (desc && cmd) return `${desc} · ${cmd.slice(0, 72)}`;
    if (cmd) return cmd.slice(0, 110);
    if (filePath) return filePath.slice(0, 110);
    if (desc) return desc.slice(0, 110);
    const target = str(targetObj.target);
    const roleId = str(targetObj.role_id) ?? str(targetObj.roleId);
    if (target) return roleId ? `${target} · ${roleId}` : target;
    const op = str(targetObj.op);
    if (op) return op;
    const action = str(targetObj.action);
    const taskId = str(targetObj.task_id) ?? str(targetObj.taskId);
    if (action && taskId) return `${action} · ${taskId.slice(0, 12)}`;
    if (taskId) return taskId.slice(0, 24);
    if (isLazy) {
      const toolName =
        str(obj.ToolName) ?? str(obj.toolName) ?? str(obj.tool_name);
      const serverName =
        str(obj.ServerName) ?? str(obj.serverName) ?? str(obj.server_name);
      if (serverName && toolName) return `${serverName} / ${toolName}`;
      if (toolName) return toolName;
    }
  }
  if (isBuiltinBareWork) {
    return resolveWorkToolActionVerb(name);
  }
  return previewJson(rawInput, 100) ?? name;
}

export interface ExtractContentTextOptions {
  readonly knownMcpServers?: readonly string[];
}

export function extractContentText(
  content: unknown,
  opts?: ExtractContentTextOptions,
): {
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
      const meta = isRec(block.meta)
        ? block.meta
        : isRec(block._meta)
          ? block._meta
          : undefined;
      const rawOriginChildId =
        str(block.originChildSessionId) ?? str(meta?.originChildSessionId);
      const rawDelegatedChildId = rawOriginChildId
        ? undefined
        : (str(block.delegatedChildSessionId) ??
          str(meta?.delegatedChildSessionId) ??
          str(meta?.childSessionId) ??
          str(block.childSessionId) ??
          (isDelegationToolItem(
            name,
            str(block.mcpServer),
            str(block.mcpTool),
          )
            ? extractDelegatedChildIdFromPayload(rawIn)
            : undefined));
      const isSubagent = rawOriginChildId
        ? false
        : block.isSubagent === true ||
          meta?.isSubagent === true ||
          Boolean(rawDelegatedChildId);
      const explicitMcpServer = str(block.mcpServer) ?? str(meta?.mcpServer);
      const summary = formatToolSummary(name, rawIn, explicitMcpServer);
      const inputPreview = previewJson(rawIn, TOOL_INPUT_PREVIEW_LIMIT);
      const explicitOutputTail =
        typeof block.outputTail === "string" && block.outputTail.length > 0
          ? block.outputTail
          : typeof meta?.outputTail === "string" && meta.outputTail.length > 0
            ? meta.outputTail
            : undefined;
      const explicitBrief = str(block.brief) ?? str(meta?.brief);
      const explicitStartedAtMs = earliestValidTimestamp(
        num(block.startedAtMs),
        num(block.startedAt),
        num(meta?.startedAtMs),
      );
      const enriched = enrichToolCallFields({
        name,
        toolKind: str(block.toolKind) ?? str(block.kind),
        status: "running",
        summary,
        ...(explicitBrief ? { brief: explicitBrief } : {}),
        isSubagent,
        ...(rawDelegatedChildId
          ? { delegatedChildSessionId: rawDelegatedChildId }
          : {}),
        ...(rawOriginChildId ? { originChildSessionId: rawOriginChildId } : {}),
        ...(str(block.parentToolCallId)
          ? { parentToolCallId: str(block.parentToolCallId) }
          : {}),
        rawInput: rawIn,
        inputPreview,
        ...(explicitOutputTail ? { outputTail: explicitOutputTail } : {}),
        locations: block.locations,
        diff: block.diff,
        viewPayload: block.viewPayload ?? meta?.viewPayload,
        command: block.command,
        ...(str(block.mcpServer) ? { mcpServer: str(block.mcpServer) } : {}),
        ...(str(block.mcpTool) ? { mcpTool: str(block.mcpTool) } : {}),
        ...(str(block.mcpSemanticKind)
          ? { mcpSemanticKind: str(block.mcpSemanticKind) }
          : {}),
        ...(opts?.knownMcpServers
          ? { knownMcpServers: opts.knownMcpServers }
          : {}),
        ...(meta ? { meta } : {}),
      });
      const tc: ToolCallItem = {
        id,
        name,
        summary,
        ...(enriched.brief ? { brief: enriched.brief } : {}),
        ...(explicitStartedAtMs !== undefined
          ? { startedAtMs: explicitStartedAtMs }
          : {}),
        status: "running",
        durationMs: 0,
        inputPreview,
        ...(explicitOutputTail ? { outputTail: explicitOutputTail } : {}),
        toolKind: enriched.toolKind,
        ...(enriched.locations ? { locations: enriched.locations } : {}),
        ...(enriched.diff ? { diff: enriched.diff } : {}),
        ...(enriched.viewPayload ? { viewPayload: enriched.viewPayload } : {}),
        ...(enriched.command ? { command: enriched.command } : {}),
        ...(enriched.mcpServer ? { mcpServer: enriched.mcpServer } : {}),
        ...(enriched.mcpTool ? { mcpTool: enriched.mcpTool } : {}),
        ...(enriched.mcpSemanticKind
          ? { mcpSemanticKind: enriched.mcpSemanticKind }
          : {}),
        ...(enriched.parentToolCallId
          ? { parentToolCallId: enriched.parentToolCallId }
          : {}),
        ...(enriched.delegatedChildSessionId
          ? {
              delegatedChildSessionId: enriched.delegatedChildSessionId,
              subagentSessionId: enriched.delegatedChildSessionId,
            }
          : {}),
        ...(enriched.originChildSessionId
          ? { originChildSessionId: enriched.originChildSessionId }
          : {}),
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

interface ToolResultEnrichment {
  readonly isSubagent?: boolean;
  readonly delegatedChildSessionId?: string;
  readonly originChildSessionId?: string;
  readonly parentToolCallId?: string;
  readonly locations?: unknown;
  readonly diff?: unknown;
  readonly viewPayload?: unknown;
  readonly outputTail?: string;
  readonly rawOutput?: unknown;
  readonly mcpSemanticKind?: string;
  readonly knownMcpServers?: readonly string[];
  readonly meta?: Rec;
}

function extractDelegatedChildIdFromPayload(raw: unknown): string | undefined {
  let obj: Rec | undefined;
  if (isRec(raw)) {
    obj = raw;
  } else if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isRec(parsed)) obj = parsed;
      } catch {
        // Not valid JSON; ignore.
      }
    }
  }
  if (!obj) return undefined;
  return (
    str(obj.child_session_id) ??
    str(obj.childSessionId) ??
    str(obj.subagent_session_id) ??
    str(obj.subagentSessionId) ??
    str(obj.delegatedChildSessionId)
  );
}

function isDelegationToolItem(
  name: string,
  mcpServer?: string,
  mcpTool?: string,
): boolean {
  if (isSubagentDelegationToolName(name)) return true;
  if (
    mcpServer?.trim().toLowerCase() === "metis-agents" &&
    mcpTool &&
    isSubagentDelegationToolName(mcpTool)
  ) {
    return true;
  }
  return false;
}

function withToolResultPatch(
  item: ToolCallItem,
  status: ToolCallItem["status"],
  outputPreview: string | undefined,
  dur: number | undefined,
  exitCode: number | undefined,
  resultEnrichment?: ToolResultEnrichment,
): ToolCallItem {
  const effectiveOutputTail =
    resultEnrichment?.outputTail !== undefined &&
    resultEnrichment.outputTail.length > 0
      ? resultEnrichment.outputTail
      : item.outputTail;
  const enriched = resultEnrichment
    ? enrichToolCallFields({
        name: item.name,
        toolKind: item.toolKind,
        status,
        summary: item.summary,
        ...(str(resultEnrichment.meta?.brief) ?? item.brief
          ? { brief: str(resultEnrichment.meta?.brief) ?? item.brief }
          : {}),
        isSubagent: resultEnrichment.isSubagent,
        delegatedChildSessionId: resultEnrichment.delegatedChildSessionId,
        originChildSessionId: resultEnrichment.originChildSessionId,
        parentToolCallId: resultEnrichment.parentToolCallId,
        inputPreview: item.inputPreview,
        rawOutput: resultEnrichment.rawOutput,
        outputPreview,
        ...(effectiveOutputTail !== undefined
          ? { outputTail: effectiveOutputTail }
          : {}),
        ...(exitCode !== undefined
          ? { exitCode }
          : item.exitCode !== undefined
            ? { exitCode: item.exitCode }
            : {}),
        locations: resultEnrichment.locations,
        diff: resultEnrichment.diff,
        viewPayload: resultEnrichment.viewPayload,
        ...(resultEnrichment.mcpSemanticKind
          ? { mcpSemanticKind: resultEnrichment.mcpSemanticKind }
          : {}),
        ...(resultEnrichment.knownMcpServers
          ? { knownMcpServers: resultEnrichment.knownMcpServers }
          : {}),
        meta: resultEnrichment.meta,
        existing: item,
      })
    : undefined;
  const delegatedChildSessionId =
    enriched?.delegatedChildSessionId ?? item.delegatedChildSessionId;
  const subagentSessionId =
    delegatedChildSessionId ?? item.subagentSessionId;
  const originChildSessionId =
    enriched?.originChildSessionId ?? item.originChildSessionId;
  const { streaming: _clearedStreaming, ...baseItem } = item;
  const viewPayload = enriched?.viewPayload ?? item.viewPayload;
  const brief = enriched?.brief ?? item.brief;
  const mcpSemanticKind = enriched?.mcpSemanticKind ?? item.mcpSemanticKind;
  return {
    ...baseItem,
    ...(brief !== undefined ? { brief } : {}),
    status,
    ...(status === "running" && item.streaming ? { streaming: true } : {}),
    ...(outputPreview !== undefined ? { outputPreview } : {}),
    ...(effectiveOutputTail !== undefined
      ? { outputTail: effectiveOutputTail }
      : {}),
    ...(dur !== undefined ? { durationMs: Math.max(0, Math.round(dur)) } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(enriched ? { toolKind: enriched.toolKind } : {}),
    ...(enriched?.locations ? { locations: enriched.locations } : {}),
    ...(enriched?.diff ? { diff: enriched.diff } : {}),
    ...(viewPayload ? { viewPayload } : {}),
    ...(enriched?.command ? { command: enriched.command } : {}),
    ...(enriched?.mcpServer ? { mcpServer: enriched.mcpServer } : {}),
    ...(enriched?.mcpTool ? { mcpTool: enriched.mcpTool } : {}),
    ...(mcpSemanticKind ? { mcpSemanticKind } : {}),
    ...(enriched?.parentToolCallId
      ? { parentToolCallId: enriched.parentToolCallId }
      : {}),
    ...(delegatedChildSessionId ? { delegatedChildSessionId } : {}),
    ...(subagentSessionId ? { subagentSessionId } : {}),
    ...(originChildSessionId ? { originChildSessionId } : {}),
  };
}

function patchChildToolResultOnParent(
  parent: ToolCallItem,
  callId: string,
  status: ToolCallItem["status"],
  outputPreview: string | undefined,
  dur: number | undefined,
  exitCode: number | undefined,
  resultEnrichment?: ToolResultEnrichment,
): ToolCallItem | null {
  const stepIdx = parent.subagentProgress?.recentSteps.findIndex(
    (s) => s.id === callId,
  );
  const nestedIdx = parent.nestedToolCalls?.findIndex((t) => t.id === callId);
  const hasStep = stepIdx !== undefined && stepIdx >= 0;
  const hasNested = nestedIdx !== undefined && nestedIdx >= 0;
  if (!hasStep && !hasNested) return null;

  let nextProgress = parent.subagentProgress;
  if (hasStep && parent.subagentProgress) {
    const prevSteps = parent.subagentProgress.recentSteps.map((s) => ({ ...s }));
    const prevStep = prevSteps[stepIdx!]!;
    const prevStatus = prevStep.status;
    let completedSteps = parent.subagentProgress.completedSteps;
    let runningSteps = parent.subagentProgress.runningSteps;
    let failedSteps = parent.subagentProgress.failedSteps;
    if (prevStatus !== status) {
      if (prevStatus === "running") runningSteps = Math.max(0, runningSteps - 1);
      else if (prevStatus === "done")
        completedSteps = Math.max(0, completedSteps - 1);
      else if (prevStatus === "error") failedSteps = Math.max(0, failedSteps - 1);
      if (status === "running") runningSteps += 1;
      else if (status === "done") completedSteps += 1;
      else if (status === "error") failedSteps += 1;
    }
    prevSteps[stepIdx!] = {
      ...prevStep,
      status,
      ...(dur !== undefined ? { durationMs: Math.max(0, Math.round(dur)) } : {}),
    };
    let activeAction: string | undefined;
    for (let i = prevSteps.length - 1; i >= 0; i -= 1) {
      const step = prevSteps[i]!;
      if (step.status === "running") {
        activeAction = step.summary || step.name;
        break;
      }
    }
    nextProgress = {
      ...parent.subagentProgress,
      ...(activeAction ? { activeAction } : { activeAction: undefined }),
      completedSteps,
      runningSteps,
      failedSteps,
      recentSteps: prevSteps,
    };
    if (!activeAction) {
      const { activeAction: _drop, ...cleanProgress } = nextProgress;
      nextProgress = cleanProgress;
    }
  }

  let nextNested = parent.nestedToolCalls;
  if (hasNested && parent.nestedToolCalls) {
    const copy = parent.nestedToolCalls.map((t) => ({ ...t }));
    copy[nestedIdx!] = withToolResultPatch(
      copy[nestedIdx!]!,
      status,
      outputPreview,
      dur,
      exitCode,
      resultEnrichment,
    );
    nextNested = copy;
  }

  return {
    ...parent,
    ...(nextProgress ? { subagentProgress: nextProgress } : {}),
    ...(nextNested ? { nestedToolCalls: nextNested } : {}),
  };
}

function patchToolBlocks(
  blocks: AssistantBlock[] | undefined,
  callId: string | undefined,
  status: ToolCallItem["status"],
  outputPreview: string | undefined,
  dur: number | undefined,
  exitCode: number | undefined,
  resultEnrichment?: ToolResultEnrichment,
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
        resultEnrichment,
      );
      if (!callId) break;
      continue;
    }
    if (callId) {
      for (let ti = blk.tools.length - 1; ti >= 0; ti -= 1) {
        const patchedParent = patchChildToolResultOnParent(
          blk.tools[ti]!,
          callId,
          status,
          outputPreview,
          dur,
          exitCode,
          resultEnrichment,
        );
        if (patchedParent) {
          blk.tools[ti] = patchedParent;
          break;
        }
      }
    }
  }
}

export interface ToolResultApplyOptions {
  readonly callStartTimes?: ReadonlyMap<string, number>;
  readonly fallbackStartTime?: number;
  readonly resultTime?: number;
  readonly knownMcpServers?: readonly string[];
}

export function settleRunningTools(
  messages: MessageItem[],
  opts?: SettleRunningToolTreeOptions,
): boolean {
  return settleRunningToolTree(messages, opts);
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
  const extractedRaw = extractToolOutputText(rawOut, TOOL_OUTPUT_TAIL_MAX_BYTES * 2);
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
  const explicitTail =
    typeof data.outputTail === "string" && data.outputTail.length > 0
      ? data.outputTail
      : typeof dataMeta?.outputTail === "string" && dataMeta.outputTail.length > 0
        ? dataMeta.outputTail
        : undefined;
  const outputTail = explicitTail
    ? appendBoundedUtf8Tail(undefined, explicitTail, TOOL_OUTPUT_TAIL_MAX_BYTES).text
    : extracted && extracted.length > 500
      ? appendBoundedUtf8Tail(undefined, extracted, TOOL_OUTPUT_TAIL_MAX_BYTES).text
      : undefined;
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
  const rawOriginChildId =
    str(dataMeta?.originChildSessionId) ?? str(data.originChildSessionId);
  const rawDelegatedChildId = rawOriginChildId
    ? undefined
    : (str(data.delegatedChildSessionId) ??
      str(dataMeta?.delegatedChildSessionId) ??
      str(dataMeta?.childSessionId) ??
      str(data.childSessionId) ??
      (dataMeta?.isSubagent === true ? str(dataMeta?.sessionId) : undefined));
  const resultEnrichment: ToolResultEnrichment = {
    isSubagent: rawOriginChildId
      ? false
      : data.isSubagent === true ||
        dataMeta?.isSubagent === true ||
        Boolean(rawDelegatedChildId),
    ...(rawDelegatedChildId
      ? { delegatedChildSessionId: rawDelegatedChildId }
      : {}),
    ...(rawOriginChildId ? { originChildSessionId: rawOriginChildId } : {}),
    ...(str(data.parentToolCallId) ?? str(dataMeta?.parentToolCallId)
      ? {
          parentToolCallId:
            str(data.parentToolCallId) ?? str(dataMeta?.parentToolCallId),
        }
      : {}),
    locations: data.locations ?? dataMeta?.locations,
    diff: data.diff ?? dataMeta?.diff,
    viewPayload: data.viewPayload ?? dataMeta?.viewPayload,
    ...(outputTail !== undefined ? { outputTail } : {}),
    rawOutput: extractedRaw ?? rawOut,
    ...(str(data.mcpSemanticKind) ?? str(dataMeta?.mcpSemanticKind)
      ? {
          mcpSemanticKind:
            str(data.mcpSemanticKind) ?? str(dataMeta?.mcpSemanticKind),
        }
      : {}),
    ...(opts?.knownMcpServers
      ? { knownMcpServers: opts.knownMcpServers }
      : {}),
    ...(dataMeta ? { meta: dataMeta } : {}),
  };
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== "assistant") continue;
    const list = msg.toolCalls ?? msg.tools;
    if (!list || list.length === 0) continue;
    const hitIdx = callId
      ? list.findIndex((t) => t.id === callId)
      : list.length - 1;
    const hit = hitIdx >= 0 ? list[hitIdx] : undefined;
    if (hit) {
      let effectiveEnrichment = resultEnrichment;
      if (
        !rawOriginChildId &&
        !resultEnrichment.delegatedChildSessionId &&
        isDelegationToolItem(hit.name, hit.mcpServer, hit.mcpTool)
      ) {
        const extractedChildId =
          extractDelegatedChildIdFromPayload(extractedRaw) ??
          extractDelegatedChildIdFromPayload(rawOut);
        if (extractedChildId) {
          effectiveEnrichment = {
            ...resultEnrichment,
            isSubagent: true,
            delegatedChildSessionId: extractedChildId,
          };
        }
      }
      const patched = withToolResultPatch(
        hit,
        status,
        outputPreview,
        dur,
        exitCode,
        effectiveEnrichment,
      );
      list[hitIdx] = patched;
      if (msg.tools && msg.toolCalls)
        msg.tools = msg.toolCalls.map((t) => ({ ...t }));
      patchToolBlocks(
        msg.blocks,
        callId,
        status,
        outputPreview,
        dur,
        exitCode,
        effectiveEnrichment,
      );
      patchToolBlocks(
        msg.committedBlocks,
        callId,
        status,
        outputPreview,
        dur,
        exitCode,
        effectiveEnrichment,
      );
      if (patched.delegatedChildSessionId) {
        mergeSyntheticSubagentCardIntoRealTool(
          messages,
          patched.id,
          patched.delegatedChildSessionId,
        );
      }
      return true;
    }
    if (callId) {
      let patchedNested = false;
      for (let ti = list.length - 1; ti >= 0; ti -= 1) {
        const patchedParent = patchChildToolResultOnParent(
          list[ti]!,
          callId,
          status,
          outputPreview,
          dur,
          exitCode,
          resultEnrichment,
        );
        if (patchedParent) {
          list[ti] = patchedParent;
          patchedNested = true;
          break;
        }
      }
      if (patchedNested) {
        if (msg.tools && msg.toolCalls)
          msg.tools = msg.toolCalls.map((t) => ({ ...t }));
        patchToolBlocks(
          msg.blocks,
          callId,
          status,
          outputPreview,
          dur,
          exitCode,
          resultEnrichment,
        );
        patchToolBlocks(
          msg.committedBlocks,
          callId,
          status,
          outputPreview,
          dur,
          exitCode,
          resultEnrichment,
        );
        return true;
      }
    }
  }
  return false;
}

const WORK_STAGE_CN_LABELS: Readonly<Record<string, string>> = {
  shaping: "立项",
  plan_review: "方案评审",
  ready: "就绪",
  active: "执行",
  review: "验收",
  blocked: "受阻",
  done: "完成",
  superseded: "已替代",
  composted: "已放弃",
};

function formatWorkStageCn(stage: string | undefined): string {
  if (!stage) return "";
  const key = stage.trim().toLowerCase();
  return WORK_STAGE_CN_LABELS[key] ?? stage.trim();
}

function summarizeExecutionContextBody(body: string, fallback: string): string {
  const withoutComments = body.replace(/<!--[\s\S]*?-->/g, "").trim();
  if (!withoutComments) return fallback;
  const lines = withoutComments
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return fallback;
  const joined = lines.slice(0, 6).join("\n");
  return joined.length > 400 ? `${joined.slice(0, 397)}…` : joined;
}

function buildExecutionContextSystemNote(
  env: ParsedExecutionContextEnvelope,
): SystemContextNote {
  let label = "事项上下文";
  if (env.kind === "work_transition") {
    const fromLabel = formatWorkStageCn(env.from);
    const toLabel = formatWorkStageCn(env.to ?? env.stage);
    label =
      fromLabel && toLabel
        ? `阶段转移 · ${fromLabel} → ${toLabel}`
        : toLabel
          ? `阶段转移 · ${toLabel}`
          : "阶段转移";
  } else if (env.kind === "review_feedback") {
    label = env.round ? `审查返工 (${env.round})` : "审查返工";
  } else if (env.kind === "missing_outputs_nudge") {
    label = "产出补齐";
  } else if (env.kind === "integration_rebase") {
    label = "合入变基";
  } else if (env.kind === "work_delta") {
    label =
      env.revision !== undefined
        ? `事项变更同步 · v${env.revision}`
        : "事项变更同步";
  } else if (env.kind === "skill_invocation") {
    const skillName = env.skill ? `/${env.skill}` : "技能";
    return {
      label: "技能",
      detail: `✦ 已激活技能 ${skillName}`,
      form: "notice",
    };
  } else if (env.kind === "skills_catalog") {
    return {
      label: "技能目录",
      detail: "已同步可用技能目录",
      form: "notice",
    };
  } else if (env.kind === "work_snapshot") {
    label =
      env.stage === "review" && env.role === "reviewer"
        ? "独立审查上下文"
        : env.revision !== undefined
          ? `事项上下文 · v${env.revision}`
          : "事项上下文";
  }
  const detail = summarizeExecutionContextBody(env.body, label);
  return {
    label,
    detail,
    form: "notice",
  };
}

const SYSTEM_REMINDER_BLOCK_RE =
  /<system-reminder>([\s\S]*?)<\/system-reminder>/gi;

interface ParsedDshExecutionContextTurn {
  readonly strippedExecutionContext: boolean;
  readonly envelopes: readonly ParsedExecutionContextEnvelope[];
  readonly visibleNotices: readonly SystemContextNote[];
  readonly userText: string;
}

function parseDshExecutionContextTurn(
  rawText: string,
): ParsedDshExecutionContextTurn {
  const envelopes: ParsedExecutionContextEnvelope[] = [];
  let strippedExecutionContext = false;

  SYSTEM_REMINDER_BLOCK_RE.lastIndex = 0;
  let remaining = rawText.replace(
    SYSTEM_REMINDER_BLOCK_RE,
    (fullMatch, innerRaw: string) => {
      const parsedList = parseExecutionContextEnvelopes(innerRaw ?? "");
      if (parsedList.length === 0) return fullMatch;
      envelopes.push(...parsedList);
      strippedExecutionContext = true;
      return "";
    },
  );

  // Also handle direct (non-<system-reminder>-wrapped) pure execution context envelopes.
  if (!strippedExecutionContext) {
    const directList = parseExecutionContextEnvelopes(rawText);
    if (directList.length > 0) {
      envelopes.push(...directList);
      strippedExecutionContext = true;
      remaining = "";
    }
  }

  if (!strippedExecutionContext) {
    return {
      strippedExecutionContext: false,
      envelopes: [],
      visibleNotices: [],
      userText: rawText,
    };
  }

  const trimmedRemaining = remaining.trim();
  const unwrappedUserText =
    trimmedRemaining.length > 0
      ? unwrapMetisUserMessageEnvelope(trimmedRemaining)
      : "";
  const isSystemOnlyTurn = unwrappedUserText.trim().length === 0;
  const visibleNotices: SystemContextNote[] = [];
  for (const env of envelopes) {
    const isSilentWithUser =
      env.kind === "work_snapshot" ||
      env.kind === "work_delta" ||
      env.kind === "skills_catalog";
    if (isSystemOnlyTurn || !isSilentWithUser) {
      visibleNotices.push(buildExecutionContextSystemNote(env));
    }
  }

  return {
    strippedExecutionContext: true,
    envelopes,
    visibleNotices,
    userText: unwrappedUserText,
  };
}

function extractUnwrappedExecutionContextTextFromRawBlocks(
  rawContent: unknown,
): string | undefined {
  if (!Array.isArray(rawContent)) return undefined;
  const textBlocks: string[] = [];
  let unwrappedFirst = false;
  for (const block of rawContent) {
    const rawText =
      typeof block === "string"
        ? block
        : isRec(block) &&
            (block.type === "text" || block.type === undefined) &&
            typeof block.text === "string"
          ? block.text
          : undefined;
    if (rawText === undefined) continue;
    SYSTEM_REMINDER_BLOCK_RE.lastIndex = 0;
    const stripped = rawText
      .replace(SYSTEM_REMINDER_BLOCK_RE, (fullMatch, innerRaw: string) =>
        parseExecutionContextEnvelopes(innerRaw ?? "").length > 0
          ? ""
          : fullMatch,
      )
      .trim();
    if (!stripped) continue;
    if (parseExecutionContextEnvelopes(stripped).length > 0) continue;
    let textOut = stripped;
    if (!unwrappedFirst) {
      unwrappedFirst = true;
      textOut = unwrapMetisUserMessageEnvelope(stripped);
    }
    if (textOut.length > 0) {
      textBlocks.push(textOut);
    }
  }
  return textBlocks.length > 0 ? textBlocks.join("\n") : undefined;
}

function cleanExecutionContextUserContentParts(
  parts: readonly MetisPromptContentPart[] | undefined,
): MetisPromptContentPart[] | undefined {
  if (!parts || parts.length === 0) return undefined;
  const cleaned: MetisPromptContentPart[] = [];
  let unwrappedFirstText = false;
  for (const part of parts) {
    if (part.type !== "text") {
      cleaned.push(part);
      continue;
    }
    SYSTEM_REMINDER_BLOCK_RE.lastIndex = 0;
    const stripped = part.text
      .replace(SYSTEM_REMINDER_BLOCK_RE, (fullMatch, innerRaw: string) =>
        parseExecutionContextEnvelopes(innerRaw ?? "").length > 0
          ? ""
          : fullMatch,
      )
      .trim();
    if (!stripped) continue;
    if (parseExecutionContextEnvelopes(stripped).length > 0) continue;
    let textOut = stripped;
    if (!unwrappedFirstText) {
      unwrappedFirstText = true;
      textOut = unwrapMetisUserMessageEnvelope(stripped);
    }
    if (textOut.length > 0) {
      cleaned.push({ type: "text", text: textOut });
    }
  }
  return cleaned.length > 0 ? cleaned : undefined;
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
            const mergedKind =
              tc.toolKind && tc.toolKind !== "other"
                ? tc.toolKind
                : (existingTool.toolKind ?? tc.toolKind);
            const mergedDelegatedId =
              tc.delegatedChildSessionId ?? existingTool.delegatedChildSessionId;
            const mergedSubagentId =
              mergedDelegatedId ??
              tc.subagentSessionId ??
              existingTool.subagentSessionId;
            const mergedOriginId =
              tc.originChildSessionId ?? existingTool.originChildSessionId;
            const mergedOutputTail = tc.outputTail ?? existingTool.outputTail;
            const mergedViewPayload = (() => {
              const incomingVp = tc.viewPayload;
              const existingVp = existingTool.viewPayload;
              if (!incomingVp) return existingVp;
              if (
                incomingVp.kind === "subagent" &&
                existingVp?.kind === "subagent"
              ) {
                return mergeSubagentToolViewPayload(existingVp, incomingVp);
              }
              if (
                incomingVp.kind === "execute" &&
                existingVp?.kind === "execute" &&
                incomingVp.stdout === undefined &&
                incomingVp.stderr === undefined &&
                incomingVp.combined === undefined &&
                (existingVp.stdout !== undefined ||
                  existingVp.stderr !== undefined ||
                  existingVp.combined !== undefined)
              ) {
                const mergedBrief = incomingVp.brief ?? existingVp.brief;
                return {
                  ...existingVp,
                  command: incomingVp.command || existingVp.command,
                  ...(mergedBrief !== undefined ? { brief: mergedBrief } : {}),
                  ...(incomingVp.cwd !== undefined ? { cwd: incomingVp.cwd } : {}),
                  ...(incomingVp.exitCode !== undefined
                    ? { exitCode: incomingVp.exitCode }
                    : {}),
                };
              }
              if (
                incomingVp.kind === "execute" &&
                existingVp?.kind === "execute" &&
                incomingVp.brief === undefined &&
                existingVp.brief !== undefined
              ) {
                return { ...incomingVp, brief: existingVp.brief };
              }
              return incomingVp;
            })();
            const mergedStartedAtMs = earliestValidTimestamp(
              existingTool.startedAtMs,
              tc.startedAtMs,
            );
            const mergedBrief = tc.brief ?? existingTool.brief;
            const mergedBase: ToolCallItem = {
              ...existingTool,
              ...tc,
              ...(mergedBrief !== undefined ? { brief: mergedBrief } : {}),
              ...(mergedStartedAtMs !== undefined
                ? { startedAtMs: mergedStartedAtMs }
                : {}),
              ...(mergedKind ? { toolKind: mergedKind } : {}),
              ...(tc.locations ?? existingTool.locations
                ? { locations: tc.locations ?? existingTool.locations }
                : {}),
              ...(tc.diff ?? existingTool.diff
                ? { diff: tc.diff ?? existingTool.diff }
                : {}),
              ...(mergedViewPayload ? { viewPayload: mergedViewPayload } : {}),
              ...(mergedOutputTail !== undefined
                ? { outputTail: mergedOutputTail }
                : {}),
              ...(tc.command ?? existingTool.command
                ? { command: tc.command ?? existingTool.command }
                : {}),
              ...(tc.mcpServer ?? existingTool.mcpServer
                ? { mcpServer: tc.mcpServer ?? existingTool.mcpServer }
                : {}),
              ...(tc.mcpTool ?? existingTool.mcpTool
                ? { mcpTool: tc.mcpTool ?? existingTool.mcpTool }
                : {}),
              ...(tc.mcpSemanticKind ?? existingTool.mcpSemanticKind
                ? {
                    mcpSemanticKind:
                      tc.mcpSemanticKind ?? existingTool.mcpSemanticKind,
                  }
                : {}),
              ...(tc.parentToolCallId ?? existingTool.parentToolCallId
                ? {
                    parentToolCallId:
                      tc.parentToolCallId ?? existingTool.parentToolCallId,
                  }
                : {}),
              ...(mergedDelegatedId
                ? { delegatedChildSessionId: mergedDelegatedId }
                : {}),
              ...(mergedSubagentId ? { subagentSessionId: mergedSubagentId } : {}),
              ...(mergedOriginId ? { originChildSessionId: mergedOriginId } : {}),
              ...(tc.subagentProgress ?? existingTool.subagentProgress
                ? {
                    subagentProgress:
                      tc.subagentProgress ?? existingTool.subagentProgress,
                  }
                : {}),
              ...(tc.nestedToolCalls ?? existingTool.nestedToolCalls
                ? {
                    nestedToolCalls:
                      tc.nestedToolCalls ?? existingTool.nestedToolCalls,
                  }
                : {}),
            };
            if (!preserveSettled && tc.streaming === undefined && !existingTool.outputTail) {
              delete mergedBase.streaming;
            }
            if (preserveSettled) {
              const { streaming: _dropStreaming, ...settledBase } = mergedBase;
              prev.tools[i] = {
                ...settledBase,
                status: existingTool.status,
                durationMs: existingTool.durationMs,
                ...(existingTool.outputPreview !== undefined
                  ? { outputPreview: existingTool.outputPreview }
                  : {}),
                ...(existingTool.outputTail !== undefined
                  ? { outputTail: existingTool.outputTail }
                  : {}),
                ...(existingTool.viewPayload !== undefined
                  ? { viewPayload: existingTool.viewPayload }
                  : {}),
                ...(existingTool.exitCode !== undefined
                  ? { exitCode: existingTool.exitCode }
                  : {}),
              };
            } else {
              prev.tools[i] = mergedBase;
            }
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

function extractOrderedUserContentParts(
  rawContent: unknown,
  explicitParts?: unknown,
): MetisPromptContentPart[] | undefined {
  const parsedExplicit = parseMetisPromptContentParts(explicitParts);
  if (parsedExplicit && parsedExplicit.length > 0) {
    return expandInlineContextTagsInContentParts(parsedExplicit);
  }
  if (typeof rawContent === "string") {
    const inlineParsed = parseInlineContextPartsFromText(rawContent);
    return inlineParsed && inlineParsed.length > 0 ? inlineParsed : undefined;
  }
  if (!Array.isArray(rawContent)) return undefined;

  const parts: MetisPromptContentPart[] = [];
  let hasStructuredOrMedia = false;
  for (const block of rawContent) {
    if (typeof block === "string") {
      if (block.length > 0) parts.push({ type: "text", text: block });
      continue;
    }
    if (!isRec(block)) continue;
    const type = str(block.type);
    if (type === "text" && typeof block.text === "string") {
      if (block.text.length > 0) {
        parts.push({ type: "text", text: block.text });
      }
    } else if (type === "image") {
      hasStructuredOrMedia = true;
      const att = isRec(block.attachment) ? block.attachment : undefined;
      const receiptId =
        str(att?.attachmentId) ??
        str(block.attachmentId) ??
        str(att?.receiptId) ??
        str(block.receiptId);
      const mimeType = (
        str(att?.mediaType) ??
        str(att?.mimeType) ??
        str(att?.media_type) ??
        str(block.mediaType) ??
        str(block.mimeType) ??
        str(block.media_type) ??
        "image/png"
      ).toLowerCase();
      const name =
        str(att?.name) ??
        str(att?.filename) ??
        str(block.name) ??
        str(block.filename) ??
        "image";
      const sizeBytes = num(att?.bytes) ?? num(block.bytes) ?? num(block.sizeBytes);
      const width = num(att?.width) ?? num(block.width);
      const height = num(att?.height) ?? num(block.height);
      const rawData =
        typeof block.data === "string" && block.data.trim().length > 0
          ? block.data.trim()
          : typeof att?.data === "string" && att.data.trim().length > 0
            ? att.data.trim()
            : undefined;
      const previewUrl = buildSafeImageDataUrl(rawData, mimeType);
      parts.push({
        type: "image",
        name,
        mimeType,
        ...(rawData ? { dataBase64: rawData } : {}),
        ...(sizeBytes !== undefined && sizeBytes >= 0
          ? { sizeBytes: Math.floor(sizeBytes) }
          : {}),
        ...(width !== undefined && width > 0 ? { width: Math.floor(width) } : {}),
        ...(height !== undefined && height > 0
          ? { height: Math.floor(height) }
          : {}),
        ...(receiptId ? { receiptId } : {}),
        ...(previewUrl ? { previewUrl } : {}),
      });
    } else if (type === "file") {
      hasStructuredOrMedia = true;
      const att = isRec(block.attachment) ? block.attachment : undefined;
      const receiptId =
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
      const sizeBytes = num(att?.bytes) ?? num(block.bytes) ?? num(block.sizeBytes);
      const mimeType = (
        str(att?.mediaType) ??
        str(att?.mimeType) ??
        str(att?.media_type) ??
        str(block.mediaType) ??
        str(block.mimeType) ??
        str(block.media_type) ??
        "application/octet-stream"
      ).toLowerCase();
      parts.push({
        type: "file",
        name,
        mimeType,
        ...(sizeBytes !== undefined && sizeBytes >= 0
          ? { sizeBytes: Math.floor(sizeBytes) }
          : {}),
        ...(receiptId ? { receiptId } : {}),
      });
    } else {
      const parsed = parseMetisPromptContentParts([block]);
      if (parsed && parsed.length > 0) {
        hasStructuredOrMedia = true;
        parts.push(...parsed);
      }
    }
  }
  if (parts.length === 0) return undefined;
  const expanded = expandInlineContextTagsInContentParts(parts);
  const hasNonText =
    hasStructuredOrMedia || expanded.some((p) => p.type !== "text");
  if (!hasNonText) return undefined;
  return expanded;
}

export function normalizeWireEventMessages(
  entry: unknown,
  fallbackSeq: number,
  opts?: ExtractContentTextOptions,
): MessageItem[] {
  const ev = unwrapEvent(entry);
  if (!isRec(entry) || !ev) return [];
  if (isNonAppendSurfaceEvent(ev)) return [];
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
  if (!role) return [];
  const rawUserOrAssistantContent =
    msgObj.content ?? data.content ?? ev.content ?? data.text ?? ev.text;
  const { text, thinking, tools, blocks, mediaAttachments } = extractContentText(
    rawUserOrAssistantContent,
    opts,
  );
  const userContentParts =
    role === "user"
      ? extractOrderedUserContentParts(
          rawUserOrAssistantContent,
          msgObj.contentParts ?? data.contentParts ?? ev.contentParts,
        )
      : undefined;
  if (
    !text &&
    !thinking &&
    tools.length === 0 &&
    mediaAttachments.length === 0 &&
    (!userContentParts || userContentParts.length === 0)
  )
    return [];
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
    const execTurn = parseDshExecutionContextTurn(text);
    if (execTurn.strippedExecutionContext) {
      const cleanedParts = cleanExecutionContextUserContentParts(userContentParts);
      const cleanedPartsText = cleanedParts
        ? cleanedParts
            .filter((p): p is Extract<MetisPromptContentPart, { type: "text" }> => p.type === "text")
            .map((p) => p.text)
            .join("\n")
        : "";
      const unwrappedRawBlockText =
        extractUnwrappedExecutionContextTextFromRawBlocks(
          rawUserOrAssistantContent,
        );
      const effectiveUserText =
        cleanedPartsText.length > 0
          ? cleanedPartsText
          : (unwrappedRawBlockText ?? execTurn.userText);
      const hasUserPayload =
        effectiveUserText.trim().length > 0 ||
        mediaAttachments.length > 0 ||
        Boolean(cleanedParts && cleanedParts.some((p) => p.type !== "text"));
      const noticeMsgs: MessageItem[] = execTurn.visibleNotices.map(
        (note, idx) => ({
          id:
            !hasUserPayload && execTurn.visibleNotices.length === 1
              ? id
              : `${id}-ctx-${idx}`,
          seq,
          role: "assistant",
          content: "",
          systemContext: note,
          timestamp,
          ...(createdAt ? { createdAt } : {}),
        }),
      );
      if (!hasUserPayload) {
        return noticeMsgs;
      }
      const parsed = parseSerializedPromptContext(effectiveUserText);
      const effectiveContentParts =
        cleanedParts && cleanedParts.length > 0 ? cleanedParts : undefined;
      const hasInlineStructured = Boolean(
        effectiveContentParts?.some(
          (p) =>
            p.type === "pasted_text" ||
            p.type === "file_ref" ||
            p.type === "quote" ||
            p.type === "resource_link",
        ),
      );
      const hasInterleavedMedia = Boolean(
        effectiveContentParts &&
          effectiveContentParts.some(
            (p) => p.type === "image" || p.type === "file",
          ) &&
          effectiveContentParts.some((p) => p.type === "text") &&
          parsed.attachments.length === 0,
      );
      const preserveContentParts =
        Boolean(msgObj.contentParts ?? data.contentParts ?? ev.contentParts) ||
        hasInlineStructured ||
        hasInterleavedMedia;
      const userMsg: MessageItem = {
        id,
        seq,
        role: "user",
        content: parsed.text,
        ...(parsed.attachments.length > 0
          ? { attachments: parsed.attachments }
          : {}),
        ...(mediaAttachments.length > 0 ? { mediaAttachments } : {}),
        ...(preserveContentParts && effectiveContentParts
          ? { contentParts: effectiveContentParts }
          : {}),
        timestamp,
        ...(createdAt ? { createdAt } : {}),
      };
      return [...noticeMsgs, userMsg];
    }

    const sysNote =
      mediaAttachments.length === 0
        ? buildSystemContextNote(data, msgObj, text)
        : null;
    if (sysNote)
      return [
        {
          id,
          seq,
          role: "assistant",
          content: "",
          systemContext: sysNote,
          timestamp,
          ...(createdAt ? { createdAt } : {}),
        },
      ];
    const parsed = parseSerializedPromptContext(text);
    const effectiveContentParts =
      userContentParts && userContentParts.length > 0
        ? userContentParts
        : undefined;
    // Only emit contentParts for DSH user messages when they actually interleave
    // structured inline parts (pasted_text/file_ref/quote/resource_link) or
    // interleave media with text in multi-block order (keep legacy single-text +
    // trailing-media or legacy <metis_context> messages backward-compatible).
    const hasInlineStructured = Boolean(
      effectiveContentParts?.some(
        (p) =>
          p.type === "pasted_text" ||
          p.type === "file_ref" ||
          p.type === "quote" ||
          p.type === "resource_link",
      ),
    );
    const hasInterleavedMedia = Boolean(
      effectiveContentParts &&
        effectiveContentParts.some(
          (p) => p.type === "image" || p.type === "file",
        ) &&
        effectiveContentParts.some((p) => p.type === "text") &&
        parsed.attachments.length === 0,
    );
    const preserveContentParts =
      Boolean(msgObj.contentParts ?? data.contentParts ?? ev.contentParts) ||
      hasInlineStructured ||
      hasInterleavedMedia;
    return [
      {
        id,
        seq,
        role: "user",
        content: parsed.text,
        ...(parsed.attachments.length > 0
          ? { attachments: parsed.attachments }
          : {}),
        ...(mediaAttachments.length > 0 ? { mediaAttachments } : {}),
        ...(preserveContentParts && effectiveContentParts
          ? { contentParts: effectiveContentParts }
          : {}),
        timestamp,
        ...(createdAt ? { createdAt } : {}),
      },
    ];
  }
  return [
    {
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
    },
  ];
}

export function normalizeWireEventMessage(
  entry: unknown,
  fallbackSeq: number,
  opts?: ExtractContentTextOptions,
): MessageItem | null {
  const msgs = normalizeWireEventMessages(entry, fallbackSeq, opts);
  if (msgs.length === 0) return null;
  return msgs[msgs.length - 1] ?? null;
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
  const commandName =
    (runInfo?.name ?? str(data.name) ?? str(ev.name))
      ?.replace(/^\/+/, "")
      .trim() || undefined;
  const rawArgs =
    runInfo?.args ??
    (typeof data.commandArgs === "string"
      ? data.commandArgs.trim()
      : undefined) ??
    (typeof data.args === "string" ? data.args.trim() : undefined) ??
    (typeof ev.commandArgs === "string" ? ev.commandArgs.trim() : undefined) ??
    (typeof ev.args === "string" ? ev.args.trim() : undefined);
  const commandArgs = rawArgs && rawArgs.length > 0 ? rawArgs : undefined;
  const commandCategory =
    parseMetisCommandCategory(data.commandCategory ?? ev.commandCategory) ??
    (commandName ? classifySlashCommandCategory(commandName) : "query");
  const commandLine = commandName
    ? commandArgs
      ? `/${commandName} ${commandArgs}`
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
      ...(commandArgs ? { commandArgs } : {}),
      commandCategory,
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
  opts?: {
    readonly isRunning?: boolean;
    readonly knownMcpServers?: readonly string[];
  },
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
        ...(opts?.knownMcpServers
          ? { knownMcpServers: opts.knownMcpServers }
          : {}),
      })
    )
      continue;
    const turnErr = extractTurnEndError(item);
    if (kind === "turn/end") {
      const endTime = num(ev?.time);
      settleRunningTools(out, {
        terminalStatus: turnErr ? "error" : "done",
        ...(endTime !== undefined ? { nowMs: endTime } : {}),
      });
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
    const msgs = normalizeWireEventMessages(
      item,
      seq,
      opts?.knownMcpServers
        ? { knownMcpServers: opts.knownMcpServers }
        : undefined,
    );
    for (const msg of msgs) {
      if (msg.role === "assistant") {
        const msgTime =
          num(ev?.time) ??
          (isRec(item) ? num(item.time) : undefined) ??
          msg.createdAt;
        if (msgTime !== undefined && msgTime > 0) {
          lastAssistantTime = msgTime;
          const stampStartedAt = (items?: ToolCallItem[]): void => {
            if (!items) return;
            for (const tc of items) {
              if (tc.startedAtMs === undefined) tc.startedAtMs = msgTime;
              if (tc.id && !toolCallTimes.has(tc.id)) {
                toolCallTimes.set(tc.id, tc.startedAtMs);
              }
            }
          };
          stampStartedAt(msg.toolCalls);
          stampStartedAt(msg.tools);
          if (msg.blocks) {
            for (const blk of msg.blocks) {
              if (blk.kind === "tools") stampStartedAt(blk.tools);
            }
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
        const tail = out[out.length - 1];
        if (tail && tail.role === "assistant" && tail.blocks && tail.blocks.length > 1) {
          for (let bi = 1; bi < tail.blocks.length; bi += 1) {
            const blk = tail.blocks[bi];
            if (blk?.kind === "text" && blk.text.trim().length > 0) {
              settlePriorNonSubagentTools(tail, bi, msgTime);
            }
          }
        }
      } else {
        for (const prev of out) {
          if (prev.role === "assistant" && prev.blocks && prev.blocks.length > 0) {
            settlePriorNonSubagentTools(prev, prev.blocks.length, msg.createdAt);
          }
        }
        out.push(msg);
      }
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
  if (!opts?.isRunning) {
    settleRunningTools(out, {
      terminalStatus: "done",
      ...(lastAssistantTime !== undefined ? { nowMs: lastAssistantTime } : {}),
    });
  }
  return out;
}
