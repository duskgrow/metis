import type { MetisPromptContentPart } from "@metis/protocol/runtime";
import { buildSafeImageDataUrl, formatByteSize } from "../bridge/media-attachments";
import type { ComposerAttachment } from "../bridge/types-session";

export type { MetisPromptContentPart };

/**
 * Private-Use-Area sentinel markers bracketing inline atomic nodes inside the
 * CodeMirror 6 text buffer (`\uE000metis:<id>\uE001`).
 *
 * PUA code points cannot collide with normal user text/code, stay intact across
 * CodeMirror undo/redo transactions, and allow atomic cursor/Backspace behavior.
 */
export const COMPOSER_SENTINEL_START = "\uE000";
export const COMPOSER_SENTINEL_END = "\uE001";
export const COMPOSER_SENTINEL_PREFIX = `${COMPOSER_SENTINEL_START}metis:`;

export const AUTO_COLLAPSE_PASTE_MIN_LINES = 6;
export const AUTO_COLLAPSE_PASTE_MIN_CHARS = 260;

const SENTINEL_ID_RE = /^[a-zA-Z0-9_-]+$/;
const FORBIDDEN_INLINE_NODE_IDS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const SENTINEL_TOKEN_SOURCE = "\uE000metis:([a-zA-Z0-9_-]+)\uE001";
const DATA_URL_BASE64_RE = /^data:[^;]+;base64,(.+)$/i;

export type ComposerInlineNode =
  | {
      readonly id: string;
      readonly kind: "pasted_text";
      readonly label: string;
      readonly text: string;
      readonly lineCount: number;
    }
  | {
      readonly id: string;
      readonly kind: "image";
      readonly name: string;
      readonly mimeType: string;
      readonly dataBase64?: string;
      readonly previewUrl?: string;
      readonly sizeBytes: number;
      readonly width?: number;
      readonly height?: number;
    }
  | {
      readonly id: string;
      readonly kind: "file_ref";
      readonly path: string;
      readonly label: string;
      readonly startLine?: number;
      readonly endLine?: number;
      readonly snippet?: string;
    }
  | {
      readonly id: string;
      readonly kind: "quote";
      readonly text: string;
      readonly label: string;
      readonly source?: string;
    }
  | {
      readonly id: string;
      readonly kind: "diff_snippet";
      readonly path: string;
      readonly label: string;
      readonly text: string;
      readonly startLine?: number;
      readonly endLine?: number;
    }
  | {
      readonly id: string;
      readonly kind: "directory";
      readonly path: string;
      readonly label: string;
    };

export interface ComposerDocument {
  readonly rawBuffer: string;
  readonly inlineNodes: Readonly<Record<string, ComposerInlineNode>>;
}

/**
 * Ordered multimodal/structured content part union — unified SSOT from
 * `@metis/protocol/runtime`.
 */
export type ComposerPromptContentPart = MetisPromptContentPart;

export interface ComposerPreviewBlock {
  readonly index: number;
  readonly kind: ComposerInlineNode["kind"] | "text";
  readonly kindLabel: string;
  readonly title: string;
  readonly preview: string;
  readonly lineCount?: number;
  readonly nodeId?: string;
}

export interface SerializedComposerDocument {
  readonly contentParts: readonly ComposerPromptContentPart[];
  readonly plainDisplayText: string;
  readonly hasStructuredContent: boolean;
  readonly isEmpty: boolean;
  readonly referencedNodeIds: readonly string[];
  readonly previewBlocks: readonly ComposerPreviewBlock[];
}

export interface ComposerSentinelMatch {
  readonly id: string;
  readonly from: number;
  readonly to: number;
  readonly token: string;
}

export interface ExpandPastedNodeResult {
  readonly doc: ComposerDocument;
  readonly node: Extract<ComposerInlineNode, { kind: "pasted_text" }>;
  readonly insertedFrom: number;
  readonly insertedTo: number;
}

export interface CollapseRangeToPastedResult {
  readonly doc: ComposerDocument;
  readonly node: Extract<ComposerInlineNode, { kind: "pasted_text" }>;
  readonly tokenStart: number;
  readonly tokenEnd: number;
}

export interface InsertInlineNodeResult {
  readonly doc: ComposerDocument;
  readonly tokenStart: number;
  readonly tokenEnd: number;
}

export interface ComposerEditorTrigger {
  readonly kind: "slash" | "file";
  readonly token: string;
  readonly query: string;
  readonly from: number;
  readonly to: number;
}

export function createEmptyComposerDocument(): ComposerDocument {
  return {
    rawBuffer: "",
    inlineNodes: {},
  };
}

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

export function countTextLines(text: string): number {
  if (text.length === 0) return 0;
  return normalizeLineEndings(text).split("\n").length;
}

/**
 * Auto-collapse threshold for long plain-text pastes (matches Metis's existing
 * `>= 6 lines || >= 260 chars` heuristic after `\r\n` -> `\n` normalization).
 */
export function shouldAutoCollapsePaste(text: string): boolean {
  if (!text) return false;
  const normalized = normalizeLineEndings(text);
  if (normalized.length >= AUTO_COLLAPSE_PASTE_MIN_CHARS) return true;
  return normalized.split("\n").length >= AUTO_COLLAPSE_PASTE_MIN_LINES;
}

export function sanitizeInlineNodeId(rawId: string): string {
  const cleaned = rawId.replace(/[^a-zA-Z0-9_-]/g, "_");
  if (
    !cleaned ||
    !SENTINEL_ID_RE.test(cleaned) ||
    FORBIDDEN_INLINE_NODE_IDS.has(cleaned)
  ) {
    throw new Error(`Invalid composer inline node id: ${JSON.stringify(rawId)}`);
  }
  return cleaned;
}

export function createSentinelToken(nodeId: string): string {
  if (!SENTINEL_ID_RE.test(nodeId) || FORBIDDEN_INLINE_NODE_IDS.has(nodeId)) {
    throw new Error(
      `Composer inline node id must match [a-zA-Z0-9_-]+: ${JSON.stringify(nodeId)}`,
    );
  }
  return `${COMPOSER_SENTINEL_PREFIX}${nodeId}${COMPOSER_SENTINEL_END}`;
}

function getOwnInlineNode(
  inlineNodes: Readonly<Record<string, ComposerInlineNode>>,
  id: string,
): ComposerInlineNode | undefined {
  if (!Object.prototype.hasOwnProperty.call(inlineNodes, id)) return undefined;
  return inlineNodes[id];
}

export function findSentinelTokens(rawBuffer: string): ComposerSentinelMatch[] {
  if (!rawBuffer.includes(COMPOSER_SENTINEL_START)) return [];
  const re = new RegExp(SENTINEL_TOKEN_SOURCE, "g");
  const matches: ComposerSentinelMatch[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(rawBuffer)) !== null) {
    const token = match[0];
    const id = match[1];
    if (!id) continue;
    matches.push({
      id,
      from: match.index,
      to: match.index + token.length,
      token,
    });
  }
  return matches;
}

export function stripSentinelTokens(rawBuffer: string): string {
  if (!rawBuffer.includes(COMPOSER_SENTINEL_START)) return rawBuffer;
  return rawBuffer.replace(new RegExp(SENTINEL_TOKEN_SOURCE, "g"), "");
}

export function isOffsetInsideSentinel(
  rawBuffer: string,
  offset: number,
): boolean {
  const matches = findSentinelTokens(rawBuffer);
  for (const m of matches) {
    if (offset > m.from && offset < m.to) {
      return true;
    }
  }
  return false;
}

function formatLineRangeSuffix(
  startLine?: number,
  endLine?: number,
): string {
  if (startLine === undefined || !Number.isFinite(startLine)) return "";
  const s = Math.trunc(startLine);
  if (
    endLine !== undefined &&
    Number.isFinite(endLine) &&
    Math.trunc(endLine) !== s
  ) {
    return `:${s}-${Math.trunc(endLine)}`;
  }
  return `:${s}`;
}

function compactPreviewText(text: string, limit = 140): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) return "";
  return collapsed.length > limit
    ? `${collapsed.slice(0, limit - 1)}…`
    : collapsed;
}

function extractBase64ImageData(
  node: Extract<ComposerInlineNode, { kind: "image" }>,
): string {
  const candidates = [node.dataBase64, node.previewUrl];
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const dataUrlMatch = DATA_URL_BASE64_RE.exec(trimmed);
    if (dataUrlMatch?.[1]) {
      return dataUrlMatch[1].replace(/\s+/g, "");
    }
    const safeUrl = buildSafeImageDataUrl(trimmed, node.mimeType);
    if (safeUrl) {
      const parsed = DATA_URL_BASE64_RE.exec(safeUrl);
      if (parsed?.[1]) return parsed[1];
    }
    if (!trimmed.toLowerCase().startsWith("data:")) {
      return trimmed.replace(/\s+/g, "");
    }
  }
  return "";
}

function formatImagePreviewMeta(
  node: Extract<ComposerInlineNode, { kind: "image" }>,
): string {
  const parts: string[] = [];
  const subtype = node.mimeType.split("/")[1]?.toUpperCase();
  if (subtype) parts.push(subtype);
  if (
    typeof node.width === "number" &&
    typeof node.height === "number" &&
    node.width > 0 &&
    node.height > 0
  ) {
    parts.push(`${node.width}×${node.height}`);
  }
  const sizeLabel = formatByteSize(node.sizeBytes);
  if (sizeLabel) parts.push(sizeLabel);
  return parts.join(" · ") || node.mimeType;
}

function inlineNodeToContentPart(
  node: ComposerInlineNode,
): ComposerPromptContentPart {
  switch (node.kind) {
    case "pasted_text":
      return {
        type: "pasted_text",
        text: node.text,
        label: node.label,
        lineCount: node.lineCount,
      };
    case "image": {
      const dataBase64 = extractBase64ImageData(node);
      const safePreviewUrl =
        buildSafeImageDataUrl(node.previewUrl, node.mimeType) ??
        (dataBase64 ? buildSafeImageDataUrl(dataBase64, node.mimeType) : undefined);
      return {
        type: "image",
        name: node.name,
        mimeType: node.mimeType,
        ...(dataBase64 ? { dataBase64 } : {}),
        ...(Number.isFinite(node.sizeBytes) && node.sizeBytes >= 0
          ? { sizeBytes: Math.trunc(node.sizeBytes) }
          : {}),
        ...(node.width !== undefined && node.width > 0
          ? { width: Math.trunc(node.width) }
          : {}),
        ...(node.height !== undefined && node.height > 0
          ? { height: Math.trunc(node.height) }
          : {}),
        ...(safePreviewUrl ? { previewUrl: safePreviewUrl } : {}),
      };
    }
    case "file_ref":
      return {
        type: "file_ref",
        path: node.path,
        ...(node.label ? { label: node.label } : {}),
        ...(node.startLine !== undefined ? { startLine: node.startLine } : {}),
        ...(node.endLine !== undefined ? { endLine: node.endLine } : {}),
        ...(node.snippet !== undefined ? { snippet: node.snippet } : {}),
      };
    case "quote":
      return {
        type: "quote",
        text: node.text,
        ...(node.label ? { label: node.label } : {}),
        ...(node.source ? { source: node.source } : {}),
      };
    case "diff_snippet":
      return {
        type: "file_ref",
        path: node.path,
        ...(node.label ? { label: node.label } : {}),
        ...(node.startLine !== undefined ? { startLine: node.startLine } : {}),
        ...(node.endLine !== undefined ? { endLine: node.endLine } : {}),
        snippet: node.text,
      };
    case "directory":
      return {
        type: "file_ref",
        path: node.path,
        ...(node.label ? { label: node.label } : {}),
      };
  }
}

function inlineNodeToDisplayToken(node: ComposerInlineNode): string {
  switch (node.kind) {
    case "pasted_text":
      return `[${node.label}]`;
    case "image":
      return `[图片: ${node.name}]`;
    case "file_ref":
      return `@${node.path}${formatLineRangeSuffix(node.startLine, node.endLine)}`;
    case "quote":
      return `[引用: ${node.label}]`;
    case "diff_snippet":
      return `[Diff: ${node.path}${formatLineRangeSuffix(node.startLine, node.endLine)}]`;
    case "directory":
      return `[目录: ${node.path}]`;
  }
}

function inlineNodeToPreviewBlock(
  node: ComposerInlineNode,
  index: number,
): ComposerPreviewBlock {
  switch (node.kind) {
    case "pasted_text":
      return {
        index,
        kind: "pasted_text",
        kindLabel: "粘贴片段",
        title: node.label,
        preview: compactPreviewText(node.text),
        lineCount: node.lineCount,
        nodeId: node.id,
      };
    case "image":
      return {
        index,
        kind: "image",
        kindLabel: "图片",
        title: node.name,
        preview: formatImagePreviewMeta(node),
        nodeId: node.id,
      };
    case "file_ref": {
      const rangeSuffix = formatLineRangeSuffix(node.startLine, node.endLine);
      const hasSnippet = typeof node.snippet === "string" && node.snippet.length > 0;
      return {
        index,
        kind: "file_ref",
        kindLabel: hasSnippet ? "代码片段" : "文件引用",
        title: node.label || `${node.path}${rangeSuffix}`,
        preview: hasSnippet
          ? compactPreviewText(node.snippet!)
          : `${node.path}${rangeSuffix}`,
        ...(hasSnippet ? { lineCount: countTextLines(node.snippet!) } : {}),
        nodeId: node.id,
      };
    }
    case "quote":
      return {
        index,
        kind: "quote",
        kindLabel: "引用",
        title: node.label,
        preview: compactPreviewText(node.text),
        lineCount: countTextLines(node.text),
        nodeId: node.id,
      };
    case "diff_snippet":
      return {
        index,
        kind: "diff_snippet",
        kindLabel: "Diff 片段",
        title: node.label,
        preview: compactPreviewText(node.text),
        lineCount: countTextLines(node.text),
        nodeId: node.id,
      };
    case "directory":
      return {
        index,
        kind: "directory",
        kindLabel: "参考目录",
        title: node.label,
        preview: node.path,
        nodeId: node.id,
      };
  }
}

/**
 * Scan `doc.rawBuffer` left-to-right and emit canonical ordered `contentParts`,
 * `plainDisplayText`, `hasStructuredContent`, and human-readable `previewBlocks`.
 *
 * Dangling sentinel tokens (missing from `doc.inlineNodes`) are silently skipped
 * so PUA sentinel bytes never leak into outbound prompts or display text.
 */
export function serializeComposerDocument(
  doc: ComposerDocument,
): SerializedComposerDocument {
  const matches = findSentinelTokens(doc.rawBuffer);
  const contentParts: ComposerPromptContentPart[] = [];
  const previewBlocks: ComposerPreviewBlock[] = [];
  const referencedNodeIds: string[] = [];
  const displayChunks: string[] = [];

  let cursor = 0;
  let pendingText = "";
  let hasStructuredContent = false;

  const flushPendingText = (): void => {
    if (!pendingText) return;
    displayChunks.push(pendingText);
    if (pendingText.trim().length > 0) {
      contentParts.push({
        type: "text",
        text: pendingText,
      });
      previewBlocks.push({
        index: previewBlocks.length,
        kind: "text",
        kindLabel: "文本",
        title: "正文段落",
        preview: compactPreviewText(pendingText),
        lineCount: countTextLines(pendingText),
      });
    }
    pendingText = "";
  };

  for (const m of matches) {
    if (m.from > cursor) {
      pendingText += doc.rawBuffer.slice(cursor, m.from);
    }
    cursor = m.to;

    const node = getOwnInlineNode(doc.inlineNodes, m.id);
    if (!node) {
      // Dangling sentinel token: drop silently and allow adjacent text segments to coalesce.
      continue;
    }

    flushPendingText();
    hasStructuredContent = true;
    referencedNodeIds.push(node.id);
    contentParts.push(inlineNodeToContentPart(node));
    previewBlocks.push(inlineNodeToPreviewBlock(node, previewBlocks.length));
    displayChunks.push(inlineNodeToDisplayToken(node));
  }

  if (cursor < doc.rawBuffer.length) {
    pendingText += doc.rawBuffer.slice(cursor);
  }
  flushPendingText();

  const plainDisplayText = displayChunks.join("").trim();
  const isEmpty = contentParts.length === 0;

  return {
    contentParts,
    plainDisplayText,
    hasStructuredContent,
    isEmpty,
    referencedNodeIds,
    previewBlocks,
  };
}

/**
 * Create a `pasted_text` inline node with Metis's canonical label format.
 */
export function createPastedTextNode(
  text: string,
  id: string,
  label?: string,
): Extract<ComposerInlineNode, { kind: "pasted_text" }> {
  const safeId = sanitizeInlineNodeId(id);
  const lineCount = countTextLines(text);
  return {
    id: safeId,
    kind: "pasted_text",
    label: label ?? `粘贴片段 (${lineCount} 行)`,
    text,
    lineCount,
  };
}

/**
 * Expand a `pasted_text` inline node in-place, replacing its sentinel token
 * with `node.text` byte-for-byte and removing `nodeId` from `inlineNodes`.
 *
 * Uses slice concatenation instead of `String.prototype.replace` so `$&`/`$$`/`$1`
 * sequences inside pasted code are preserved verbatim.
 */
export function expandPastedNodeInDocument(
  doc: ComposerDocument,
  nodeId: string,
): ExpandPastedNodeResult | null {
  const node = getOwnInlineNode(doc.inlineNodes, nodeId);
  if (!node || node.kind !== "pasted_text") return null;

  const token = createSentinelToken(nodeId);
  const idx = doc.rawBuffer.indexOf(token);
  if (idx < 0) return null;

  const nextRawBuffer =
    doc.rawBuffer.slice(0, idx) +
    node.text +
    doc.rawBuffer.slice(idx + token.length);

  const nextInlineNodes: Record<string, ComposerInlineNode> = {};
  for (const [key, value] of Object.entries(doc.inlineNodes)) {
    if (key !== nodeId) {
      nextInlineNodes[key] = value;
    }
  }

  return {
    doc: {
      rawBuffer: nextRawBuffer,
      inlineNodes: nextInlineNodes,
    },
    node,
    insertedFrom: idx,
    insertedTo: idx + node.text.length,
  };
}

/**
 * Collapse an editable text range `[from, to]` in `doc.rawBuffer` into an
 * atomic `pasted_text` inline node (`粘贴片段 (N 行)`).
 */
export function collapseRangeToPastedNode(
  doc: ComposerDocument,
  from: number,
  to: number,
  newId: string,
): CollapseRangeToPastedResult | null {
  const len = doc.rawBuffer.length;
  let start = Math.max(0, Math.min(len, Math.min(from, to)));
  let end = Math.max(0, Math.min(len, Math.max(from, to)));
  if (start === end) return null;

  // Never split a sentinel token down the middle; snap outward if a boundary falls inside one.
  const sentinels = findSentinelTokens(doc.rawBuffer);
  for (const s of sentinels) {
    if (start > s.from && start < s.to) start = s.from;
    if (end > s.from && end < s.to) end = s.to;
  }

  const extracted = doc.rawBuffer.slice(start, end);
  if (!extracted) return null;

  const safeId = sanitizeInlineNodeId(newId);
  const node = createPastedTextNode(extracted, safeId);
  const token = createSentinelToken(safeId);
  const nextRawBuffer =
    doc.rawBuffer.slice(0, start) + token + doc.rawBuffer.slice(end);

  return {
    doc: {
      rawBuffer: nextRawBuffer,
      inlineNodes: {
        ...doc.inlineNodes,
        [safeId]: node,
      },
    },
    node,
    tokenStart: start,
    tokenEnd: start + token.length,
  };
}

/**
 * Insert an inline node at `[from, to]` (defaults to appending at the end of `rawBuffer`).
 */
export function insertInlineNodeInDocument(
  doc: ComposerDocument,
  node: ComposerInlineNode,
  range?: { readonly from: number; readonly to: number },
): InsertInlineNodeResult {
  const len = doc.rawBuffer.length;
  const from = range
    ? Math.max(0, Math.min(len, Math.min(range.from, range.to)))
    : len;
  const to = range
    ? Math.max(0, Math.min(len, Math.max(range.from, range.to)))
    : len;
  const token = createSentinelToken(node.id);
  const nextRawBuffer =
    doc.rawBuffer.slice(0, from) + token + doc.rawBuffer.slice(to);
  return {
    doc: {
      rawBuffer: nextRawBuffer,
      inlineNodes: {
        ...doc.inlineNodes,
        [node.id]: node,
      },
    },
    tokenStart: from,
    tokenEnd: from + token.length,
  };
}

/**
 * Remove a specific inline node's sentinel token(s) and sidecar metadata.
 */
export function removeInlineNodeFromDocument(
  doc: ComposerDocument,
  nodeId: string,
): ComposerDocument {
  if (!SENTINEL_ID_RE.test(nodeId)) return doc;
  const token = createSentinelToken(nodeId);
  const hasToken = doc.rawBuffer.includes(token);
  const hasMeta = Object.prototype.hasOwnProperty.call(doc.inlineNodes, nodeId);
  if (!hasToken && !hasMeta) return doc;

  const nextRawBuffer = hasToken ? doc.rawBuffer.split(token).join("") : doc.rawBuffer;
  const nextInlineNodes: Record<string, ComposerInlineNode> = {};
  for (const [key, value] of Object.entries(doc.inlineNodes)) {
    if (key !== nodeId) {
      nextInlineNodes[key] = value;
    }
  }
  return {
    rawBuffer: nextRawBuffer,
    inlineNodes: nextInlineNodes,
  };
}

/**
 * Remove `inlineNodes` entries whose sentinel token is no longer referenced in
 * `doc.rawBuffer` (e.g. after Backspace deletion). Call on persist/serialize
 * rather than every keystroke so active editor undo/redo can still revive nodes.
 */
export function pruneOrphanInlineNodes(
  doc: ComposerDocument,
): ComposerDocument {
  const entries = Object.entries(doc.inlineNodes);
  if (entries.length === 0) return doc;

  const liveIds = new Set(findSentinelTokens(doc.rawBuffer).map((m) => m.id));
  let hasOrphan = false;
  for (const [id] of entries) {
    if (!liveIds.has(id)) {
      hasOrphan = true;
      break;
    }
  }
  if (!hasOrphan) return doc;

  const pruned: Record<string, ComposerInlineNode> = {};
  for (const [id, node] of entries) {
    if (liveIds.has(id)) {
      pruned[id] = node;
    }
  }
  return {
    rawBuffer: doc.rawBuffer,
    inlineNodes: pruned,
  };
}

/**
 * Detect active `/` slash command or `@` workspace file mention triggers at
 * `cursorOffset` inside a sentinel-bearing `rawBuffer`.
 *
 * - Never fires when the cursor is inside a sentinel token.
 * - `/` matches at start-of-input (ignoring leading whitespace and leading
 *   sentinel tokens), excluding `//` comments and multi-segment paths (`/a/b`).
 * - `@` matches at start-of-input, after whitespace, or right after a sentinel
 *   token, never matching inside emails (`user@example.com`).
 */
export function detectEditorTrigger(
  rawBuffer: string,
  cursorOffset: number,
): ComposerEditorTrigger | null {
  const cursor = Math.max(0, Math.min(rawBuffer.length, Math.trunc(cursorOffset)));
  const sentinels = findSentinelTokens(rawBuffer);

  // Never trigger when cursor lies strictly inside a sentinel token.
  let lastSentinelEndBeforeCursor = 0;
  for (const s of sentinels) {
    if (cursor > s.from && cursor < s.to) {
      return null;
    }
    if (s.to <= cursor) {
      lastSentinelEndBeforeCursor = s.to;
    }
  }

  const tail = rawBuffer.slice(lastSentinelEndBeforeCursor, cursor);
  if (!tail) return null;

  // 1. Slash command at start-of-input (ignoring leading whitespace & leading sentinel tokens).
  const slashMatch = /^\s*(\/[^\s]*)$/.exec(tail);
  if (slashMatch?.[1]) {
    const token = slashMatch[1];
    const tokenStart = cursor - token.length;
    const prefixBeforeToken = stripSentinelTokens(rawBuffer.slice(0, tokenStart));
    if (prefixBeforeToken.trim().length === 0) {
      if (!token.startsWith("//") && !token.slice(1).includes("/")) {
        return {
          kind: "slash",
          token,
          query: token.slice(1),
          from: tokenStart,
          to: cursor,
        };
      }
      return null;
    }
  }

  // 2. Workspace file mention `@...` at start of tail (start-of-input or right after sentinel)
  //    or after whitespace. Allows Unicode letters/digits plus path characters `_ . / -`.
  const fileMatch = /(?:^|\s)(@[\p{L}\p{N}_./-]*)$/u.exec(tail);
  if (fileMatch?.[1]) {
    const token = fileMatch[1];
    const tokenStart = cursor - token.length;
    return {
      kind: "file",
      token,
      query: token.slice(1),
      from: tokenStart,
      to: cursor,
    };
  }

  return null;
}

/**
 * Returns true when a `ComposerAttachment` should live inline as a CM6 atomic
 * crease rather than piling up in `.composer-tray`. Only non-embeddable binary
 * uploads (`uploaded_file`) and external diff-review comment bundles
 * (`diff_comments`) stay in `.composer-tray`.
 */
export function isInlineEmbeddableAttachment(
  att: Pick<ComposerAttachment, "kind">,
): boolean {
  return att.kind !== "uploaded_file" && att.kind !== "diff_comments";
}

function formatQuoteSource(att: ComposerAttachment): string | undefined {
  if (!att.sourceRole && att.sourceTurnIndex === undefined && !att.sourceMessageId) {
    return undefined;
  }
  const roleLabel =
    att.sourceRole === "user"
      ? "用户消息"
      : att.sourceRole === "tool"
        ? "工具输出"
        : att.sourceRole === "assistant"
          ? "助手回复"
          : undefined;
  if (roleLabel && typeof att.sourceTurnIndex === "number") {
    return `${roleLabel} #${att.sourceTurnIndex}`;
  }
  return roleLabel ?? att.sourceMessageId;
}

/**
 * Convert an embeddable `ComposerAttachment` (image, quote, file, file_snippet,
 * diff_snippet, paste) into a canonical `ComposerInlineNode`.
 */
export function composerAttachmentToInlineNode(
  att: ComposerAttachment,
  fallbackId?: string,
): ComposerInlineNode | null {
  if (!isInlineEmbeddableAttachment(att)) return null;
  let safeId: string;
  try {
    safeId = sanitizeInlineNodeId(att.id || fallbackId || `att_${Date.now()}`);
  } catch {
    safeId = sanitizeInlineNodeId(fallbackId || `att_${Date.now()}`);
  }

  switch (att.kind) {
    case "image": {
      const mimeType = att.mediaType || "image/png";
      const safePreviewUrl =
        buildSafeImageDataUrl(att.previewUrl, mimeType) ??
        buildSafeImageDataUrl(att.dataBase64, mimeType);
      return {
        id: safeId,
        kind: "image",
        name: att.fileName ?? att.label ?? "image.png",
        mimeType,
        ...(att.dataBase64 ? { dataBase64: att.dataBase64 } : {}),
        ...(safePreviewUrl ? { previewUrl: safePreviewUrl } : {}),
        sizeBytes:
          typeof att.bytes === "number" && Number.isFinite(att.bytes)
            ? Math.max(0, Math.trunc(att.bytes))
            : 0,
        ...(typeof att.width === "number" && att.width > 0
          ? { width: Math.trunc(att.width) }
          : {}),
        ...(typeof att.height === "number" && att.height > 0
          ? { height: Math.trunc(att.height) }
          : {}),
      };
    }
    case "file": {
      const path = att.filePath ?? att.label;
      return {
        id: safeId,
        kind: "file_ref",
        path,
        label: att.label || path,
      };
    }
    case "file_snippet": {
      const path = att.filePath ?? att.label;
      const snippet = att.content ?? att.detail;
      return {
        id: safeId,
        kind: "file_ref",
        path,
        label: att.label || path,
        ...(att.startLine !== undefined ? { startLine: att.startLine } : {}),
        ...(att.endLine !== undefined ? { endLine: att.endLine } : {}),
        ...(snippet !== undefined ? { snippet } : {}),
      };
    }
    case "diff_snippet": {
      const path = att.filePath ?? att.label;
      return {
        id: safeId,
        kind: "diff_snippet",
        path,
        label: att.label || path,
        text: att.content ?? att.detail ?? "",
        ...(att.startLine !== undefined ? { startLine: att.startLine } : {}),
        ...(att.endLine !== undefined ? { endLine: att.endLine } : {}),
      };
    }
    case "quote": {
      const source = formatQuoteSource(att);
      return {
        id: safeId,
        kind: "quote",
        label: att.label || "引用",
        text: att.content ?? att.detail ?? "",
        ...(source ? { source } : {}),
      };
    }
    case "paste": {
      const text = att.content ?? att.detail ?? "";
      return createPastedTextNode(text, safeId, att.label || undefined);
    }
    case "uploaded_file":
    case "diff_comments":
      return null;
  }
}

/**
 * Find an already-referenced inline node in `doc` that is semantically identical
 * to `incoming` (used to avoid duplicate insertions when clicking Quote / Send to Composer).
 */
export function findEquivalentInlineNodeId(
  doc: ComposerDocument,
  incoming: ComposerInlineNode,
): string | null {
  const liveIds = new Set(findSentinelTokens(doc.rawBuffer).map((m) => m.id));
  for (const id of liveIds) {
    const existing = getOwnInlineNode(doc.inlineNodes, id);
    if (!existing || existing.kind !== incoming.kind) continue;
    if (existing.kind === "file_ref" && incoming.kind === "file_ref") {
      if (
        existing.path === incoming.path &&
        existing.startLine === incoming.startLine &&
        existing.endLine === incoming.endLine &&
        existing.snippet === incoming.snippet
      ) {
        return id;
      }
    } else if (existing.kind === "diff_snippet" && incoming.kind === "diff_snippet") {
      if (
        existing.path === incoming.path &&
        existing.startLine === incoming.startLine &&
        existing.endLine === incoming.endLine &&
        existing.text === incoming.text
      ) {
        return id;
      }
    } else if (existing.kind === "quote" && incoming.kind === "quote") {
      if (existing.text === incoming.text && existing.source === incoming.source) {
        return id;
      }
    } else if (existing.kind === "directory" && incoming.kind === "directory") {
      if (existing.path === incoming.path) {
        return id;
      }
    }
  }
  return null;
}

/**
 * Hydrate a `ComposerDocument` plus non-embeddable `trayAttachments` from a
 * persisted draft or `draftOverride`. Legacy drafts that stored embeddable
 * attachments (images, quotes, file refs, pastes) in `attachments[]` without
 * `inlineNodes` are migrated seamlessly into inline creases.
 */
export function hydrateComposerDocumentFromDraft(draft: {
  readonly text: string;
  readonly inlineNodes?: Readonly<Record<string, ComposerInlineNode>>;
  readonly attachments?: readonly ComposerAttachment[];
}): {
  readonly doc: ComposerDocument;
  readonly trayAttachments: ComposerAttachment[];
} {
  let doc: ComposerDocument = {
    rawBuffer: draft.text,
    inlineNodes: draft.inlineNodes ? { ...draft.inlineNodes } : {},
  };
  const trayAttachments: ComposerAttachment[] = [];

  if (draft.attachments && draft.attachments.length > 0) {
    for (let i = 0; i < draft.attachments.length; i += 1) {
      const att = draft.attachments[i];
      if (!att) continue;
      if (!isInlineEmbeddableAttachment(att)) {
        trayAttachments.push(att);
        continue;
      }
      const node = composerAttachmentToInlineNode(att, `legacy_${i + 1}`);
      if (!node) continue;
      const token = createSentinelToken(node.id);
      if (doc.rawBuffer.includes(token)) {
        doc = {
          rawBuffer: doc.rawBuffer,
          inlineNodes: {
            ...doc.inlineNodes,
            [node.id]: node,
          },
        };
      } else {
        const needsSpace =
          doc.rawBuffer.length > 0 && !/\s$/.test(doc.rawBuffer);
        const prefix = needsSpace ? " " : "";
        const nextRawBuffer = `${doc.rawBuffer}${prefix}${token}`;
        doc = {
          rawBuffer: nextRawBuffer,
          inlineNodes: {
            ...doc.inlineNodes,
            [node.id]: node,
          },
        };
      }
    }
  }

  return { doc, trayAttachments };
}

/**
 * Project live inline image nodes inside `doc` into lightweight `ComposerAttachment`
 * entries so `prepareMediaAttachmentsFromFiles` enforces the exact combined
 * image count & total byte limits across inline images.
 */
export function inlineImagesToLimitAttachments(
  doc: ComposerDocument,
): ComposerAttachment[] {
  const liveIds = new Set(findSentinelTokens(doc.rawBuffer).map((m) => m.id));
  const out: ComposerAttachment[] = [];
  for (const id of liveIds) {
    const node = getOwnInlineNode(doc.inlineNodes, id);
    if (!node || node.kind !== "image") continue;
    out.push({
      id: node.id,
      kind: "image",
      label: node.name,
      fileName: node.name,
      mediaType: node.mimeType,
      bytes: node.sizeBytes,
      ...(node.width !== undefined ? { width: node.width } : {}),
      ...(node.height !== undefined ? { height: node.height } : {}),
    });
  }
  return out;
}
