import { Fragment, useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ClipboardPaste,
  CornerUpRight,
  FileCode2,
  Image as ImageIcon,
  Link2,
  Paperclip,
  Quote,
  X,
} from "lucide-react";
import {
  expandInlineContextTagsInContentParts,
  parseSerializedPromptContext,
} from "../bridge/context-serialization";
import {
  buildSafeImageDataUrl,
  formatByteSize,
} from "../bridge/media-attachments";
import type { ParsedFileReference } from "../bridge/path-utils";
import type {
  ComposerAttachment,
  MessageItem,
  MessageMediaAttachment,
  MetisPromptContentPart,
  RendererBridge,
} from "../bridge/types";
import {
  createSentinelToken,
  type ComposerDocument,
  type ComposerInlineNode,
} from "./composer-document";
import { MarkdownBody } from "./MarkdownBody";
import type { LightboxImage } from "./MediaAttachments";

export interface PreparedUserMessageParts {
  readonly displayParts: readonly MetisPromptContentPart[];
  readonly hasStructuredParts: boolean;
  readonly nonInterleavedAttachments: readonly ComposerAttachment[];
  readonly remainingMediaAttachments: readonly MessageMediaAttachment[];
  readonly mediaByReceiptId: ReadonlyMap<string, MessageMediaAttachment>;
}

function formatLineRangeSuffix(startLine?: number, endLine?: number): string {
  if (startLine === undefined || !Number.isFinite(startLine)) return "";
  const s = Math.trunc(startLine);
  if (s < 1) return "";
  if (
    endLine !== undefined &&
    Number.isFinite(endLine) &&
    Math.trunc(endLine) > s
  ) {
    return `:${s}-${Math.trunc(endLine)}`;
  }
  return `:${s}`;
}

function formatFileRefDisplay(
  part: Extract<MetisPromptContentPart, { type: "file_ref" }>,
): string {
  const suffix = formatLineRangeSuffix(part.startLine, part.endLine);
  const pathWithLines = `${part.path}${suffix}`;
  return pathWithLines || part.label || "文件引用";
}

function formatPastedLineCount(
  part: Extract<MetisPromptContentPart, { type: "pasted_text" }>,
): number {
  if (
    typeof part.lineCount === "number" &&
    Number.isFinite(part.lineCount) &&
    part.lineCount >= 0
  ) {
    return Math.trunc(part.lineCount);
  }
  if (part.text.length === 0) return 0;
  return part.text.split(/\r?\n/).length;
}

function extractFilePathFromUri(uri: string): string | null {
  if (!/^file:\/\//i.test(uri)) return null;
  try {
    const parsed = new URL(uri);
    let decoded = decodeURIComponent(parsed.pathname);
    if (/^\/[a-zA-Z]:\//.test(decoded)) {
      decoded = decoded.slice(1);
    }
    return decoded || null;
  } catch {
    const stripped = uri.replace(/^file:\/\//i, "");
    return stripped || null;
  }
}

function dedupeContextAttachments(
  primary: readonly ComposerAttachment[],
  extra: readonly ComposerAttachment[],
): ComposerAttachment[] {
  if (extra.length === 0) return [...primary];
  const out = [...primary];
  for (const att of extra) {
    const duplicate = out.some(
      (existing) =>
        existing.kind === att.kind &&
        existing.label === att.label &&
        existing.filePath === att.filePath &&
        existing.content === att.content,
    );
    if (!duplicate) out.push(att);
  }
  return out;
}

/**
 * Normalize a user `MessageItem`'s `contentParts` for interleaved rendering:
 * - Expands any DSH-serialized inline context XML tags inside text fragments.
 * - Extracts any leading `<metis_context>...</metis_context>` block (e.g. tray
 *   `diff_comments`) so raw XML never leaks into the bubble.
 * - Computes which `mediaAttachments` are already represented inline so legacy
 *   grids are not duplicated alongside interleaved thumbnails.
 */
export function prepareUserMessageParts(
  msg: MessageItem,
): PreparedUserMessageParts {
  const rawParts = msg.contentParts;
  const mediaList = msg.mediaAttachments ?? [];
  const mediaByReceiptId = new Map<string, MessageMediaAttachment>();
  for (const item of mediaList) {
    if (item.attachmentId) {
      mediaByReceiptId.set(item.attachmentId, item);
    }
  }

  if (!rawParts || rawParts.length === 0) {
    return {
      displayParts: [],
      hasStructuredParts: false,
      nonInterleavedAttachments: msg.attachments ?? [],
      remainingMediaAttachments: mediaList,
      mediaByReceiptId,
    };
  }

  const expanded = expandInlineContextTagsInContentParts(rawParts);
  const extractedContextAttachments: ComposerAttachment[] = [];
  const cleanedParts: MetisPromptContentPart[] = [];

  for (let i = 0; i < expanded.length; i += 1) {
    const part = expanded[i]!;
    if (
      i === 0 &&
      part.type === "text" &&
      part.text.trimStart().startsWith("<metis_context>")
    ) {
      const parsed = parseSerializedPromptContext(part.text);
      if (parsed.attachments.length > 0) {
        extractedContextAttachments.push(...parsed.attachments);
        if (parsed.text.length > 0) {
          const reparsedBody = expandInlineContextTagsInContentParts([
            { type: "text", text: parsed.text },
          ]);
          cleanedParts.push(...reparsedBody);
        }
        continue;
      }
    }
    if (part.type === "text" && part.text.length === 0) continue;
    cleanedParts.push(part);
  }

  const hasStructuredParts = cleanedParts.some((p) => p.type !== "text");
  if (!hasStructuredParts) {
    return {
      displayParts: cleanedParts,
      hasStructuredParts: false,
      nonInterleavedAttachments: dedupeContextAttachments(
        msg.attachments ?? [],
        extractedContextAttachments,
      ),
      remainingMediaAttachments: mediaList,
      mediaByReceiptId,
    };
  }

  const matchedReceiptIds = new Set<string>();
  const matchedNames = new Map<string, number>();
  for (const part of cleanedParts) {
    if (part.type === "image" || part.type === "file") {
      if (part.receiptId) matchedReceiptIds.add(part.receiptId);
      const key = `${part.type}:${part.name}`;
      matchedNames.set(key, (matchedNames.get(key) ?? 0) + 1);
    }
  }

  const remainingMediaAttachments: MessageMediaAttachment[] = [];
  for (const item of mediaList) {
    if (item.attachmentId && matchedReceiptIds.has(item.attachmentId)) {
      continue;
    }
    const nameKey = `${item.kind}:${item.name ?? ""}`;
    const remainingNameMatches = matchedNames.get(nameKey) ?? 0;
    if (remainingNameMatches > 0) {
      matchedNames.set(nameKey, remainingNameMatches - 1);
      continue;
    }
    remainingMediaAttachments.push(item);
  }

  const baseAttachments = (msg.attachments ?? []).filter(
    (att) => att.kind !== "image" && att.kind !== "uploaded_file",
  );

  return {
    displayParts: cleanedParts,
    hasStructuredParts: true,
    nonInterleavedAttachments: dedupeContextAttachments(
      baseAttachments,
      extractedContextAttachments,
    ),
    remainingMediaAttachments,
    mediaByReceiptId,
  };
}

/**
 * Convert structured `MetisPromptContentPart[]` back into a `ComposerDocument`
 * (for Edit & Fork prefill) plus any remaining non-inline tray attachments.
 */
export function contentPartsToComposerDraft(
  parts: readonly MetisPromptContentPart[],
  fallbackAttachments?: readonly ComposerAttachment[],
): {
  readonly doc: ComposerDocument;
  readonly trayAttachments: ComposerAttachment[];
} {
  const expanded = expandInlineContextTagsInContentParts(parts);
  const inlineNodes: Record<string, ComposerInlineNode> = {};
  const trayAttachments: ComposerAttachment[] = [];
  let rawBuffer = "";
  let seq = 0;

  const nextId = (prefix: string): string => {
    seq += 1;
    return `${prefix}_${seq}`;
  };

  for (const part of expanded) {
    switch (part.type) {
      case "text":
        rawBuffer += part.text;
        break;
      case "image": {
        const id = nextId("img");
        inlineNodes[id] = {
          id,
          kind: "image",
          name: part.name || "image.png",
          mimeType: part.mimeType || "image/png",
          ...(part.dataBase64 ? { dataBase64: part.dataBase64 } : {}),
          ...(part.previewUrl ? { previewUrl: part.previewUrl } : {}),
          sizeBytes: part.sizeBytes ?? 0,
          ...(part.width !== undefined ? { width: part.width } : {}),
          ...(part.height !== undefined ? { height: part.height } : {}),
        };
        rawBuffer += createSentinelToken(id);
        break;
      }
      case "file_ref": {
        const id = nextId("fref");
        inlineNodes[id] = {
          id,
          kind: "file_ref",
          path: part.path,
          label: part.label || formatFileRefDisplay(part),
          ...(part.startLine !== undefined ? { startLine: part.startLine } : {}),
          ...(part.endLine !== undefined ? { endLine: part.endLine } : {}),
          ...(part.snippet !== undefined ? { snippet: part.snippet } : {}),
        };
        rawBuffer += createSentinelToken(id);
        break;
      }
      case "pasted_text": {
        const id = nextId("paste");
        const lineCount = formatPastedLineCount(part);
        inlineNodes[id] = {
          id,
          kind: "pasted_text",
          label: part.label || `粘贴片段 · ${lineCount} 行`,
          text: part.text,
          lineCount,
        };
        rawBuffer += createSentinelToken(id);
        break;
      }
      case "quote": {
        const id = nextId("quote");
        inlineNodes[id] = {
          id,
          kind: "quote",
          text: part.text,
          label:
            part.label ||
            (part.source ? `引用 · ${part.source}` : "引用片段"),
          ...(part.source ? { source: part.source } : {}),
        };
        rawBuffer += createSentinelToken(id);
        break;
      }
      case "resource_link": {
        const filePath = extractFilePathFromUri(part.uri);
        if (filePath) {
          const id = nextId("fref");
          inlineNodes[id] = {
            id,
            kind: "file_ref",
            path: filePath,
            label: part.title || part.name || filePath,
          };
          rawBuffer += createSentinelToken(id);
        } else {
          rawBuffer += part.uri;
        }
        break;
      }
      case "file": {
        trayAttachments.push({
          id: nextId("file"),
          kind: "uploaded_file",
          label: part.name || "文件附件",
          fileName: part.name,
          mediaType: part.mimeType,
          ...(part.dataBase64 ? { dataBase64: part.dataBase64 } : {}),
          ...(part.sizeBytes !== undefined ? { bytes: part.sizeBytes } : {}),
          ...(part.receiptId ? { attachmentId: part.receiptId } : {}),
        });
        break;
      }
    }
  }

  for (const att of fallbackAttachments ?? []) {
    if (att.kind === "diff_comments" || att.kind === "uploaded_file") {
      if (
        !trayAttachments.some(
          (existing) =>
            existing.kind === att.kind &&
            existing.label === att.label &&
            existing.fileName === att.fileName,
        )
      ) {
        trayAttachments.push(att);
      }
    }
  }

  return {
    doc: { rawBuffer, inlineNodes },
    trayAttachments,
  };
}

/** Concise one-line summary for the turn-rail tooltip when a user message has `contentParts`. */
export function summarizeUserMessagePreview(
  msg: MessageItem,
  maxLen = 28,
): string {
  const plain = msg.content.trim();
  if (plain) return plain.slice(0, maxLen);
  if (msg.contentParts && msg.contentParts.length > 0) {
    const pieces: string[] = [];
    for (const part of msg.contentParts) {
      if (part.type === "text") {
        const trimmed = part.text.trim();
        if (trimmed) pieces.push(trimmed);
      } else if (part.type === "image") {
        pieces.push(`[图片: ${part.name || "image"}]`);
      } else if (part.type === "file_ref") {
        pieces.push(`@${formatFileRefDisplay(part)}`);
      } else if (part.type === "pasted_text") {
        pieces.push(`[粘贴片段 · ${formatPastedLineCount(part)} 行]`);
      } else if (part.type === "quote") {
        pieces.push("[引用]");
      } else if (part.type === "resource_link") {
        pieces.push(`[${part.title || part.name}]`);
      } else if (part.type === "file") {
        pieces.push(`[文件: ${part.name}]`);
      }
    }
    const joined = pieces.join(" ").trim();
    if (joined) return joined.slice(0, maxLen);
  }
  if (msg.mediaAttachments?.length) return "图片/文件消息";
  if (msg.attachments?.length) return "附件消息";
  return "消息";
}

function isImageStandalone(
  parts: readonly MetisPromptContentPart[],
  index: number,
): boolean {
  const prev = index > 0 ? parts[index - 1] : undefined;
  const next = index + 1 < parts.length ? parts[index + 1] : undefined;
  const prevBoundary =
    !prev || (prev.type === "text" && /\n\s*$/.test(prev.text));
  const nextBoundary =
    !next || (next.type === "text" && /^\s*\n/.test(next.text));
  return prevBoundary && nextBoundary;
}

function UserMessageInlineImage({
  part,
  partIndex,
  standalone,
  matchedMedia,
  hostId,
  sessionId,
  loadAttachment,
  onOpenLightbox,
}: {
  part: Extract<MetisPromptContentPart, { type: "image" }>;
  partIndex: number;
  standalone: boolean;
  matchedMedia?: MessageMediaAttachment;
  hostId?: string;
  sessionId?: string;
  loadAttachment?: RendererBridge["getSessionAttachment"];
  onOpenLightbox?: (img: LightboxImage) => void;
}) {
  const directSrc =
    buildSafeImageDataUrl(part.previewUrl, part.mimeType) ??
    buildSafeImageDataUrl(part.dataBase64, part.mimeType) ??
    buildSafeImageDataUrl(matchedMedia?.dataUrl, part.mimeType) ??
    null;

  const attachmentId = part.receiptId ?? matchedMedia?.attachmentId;
  const mediaType = part.mimeType || matchedMedia?.mediaType || "image/png";
  const bytes = part.sizeBytes ?? matchedMedia?.bytes;
  const width = part.width ?? matchedMedia?.width;
  const height = part.height ?? matchedMedia?.height;
  const name = part.name || matchedMedia?.name || "图片附件";
  const origWidth = matchedMedia?.originalDimensions?.width;
  const origHeight = matchedMedia?.originalDimensions?.height;

  const [resolvedUrl, setResolvedUrl] = useState<string | null>(directSrc);
  const [status, setStatus] = useState<"ready" | "loading" | "error">(() =>
    directSrc ? "ready" : attachmentId ? "loading" : "error",
  );
  const [retryNonce, setRetryNonce] = useState(0);
  const loadedRef = useRef<{
    key: string;
    url: string;
    retryNonce: number;
  } | null>(null);

  const attachmentKey =
    attachmentId && hostId && sessionId
      ? `${hostId}:${sessionId}:${attachmentId}`
      : null;

  useEffect(() => {
    if (directSrc) {
      if (attachmentKey) {
        loadedRef.current = {
          key: attachmentKey,
          url: directSrc,
          retryNonce,
        };
      }
      setResolvedUrl(directSrc);
      setStatus("ready");
      return;
    }
    if (!attachmentId || !hostId || !sessionId || !loadAttachment) {
      setStatus(attachmentId ? "loading" : "error");
      return;
    }
    if (
      attachmentKey &&
      loadedRef.current &&
      loadedRef.current.key === attachmentKey &&
      loadedRef.current.retryNonce === retryNonce
    ) {
      setResolvedUrl(loadedRef.current.url);
      setStatus("ready");
      return;
    }
    let cancelled = false;
    setStatus("loading");
    void loadAttachment(hostId, sessionId, {
      attachmentId,
      mediaType,
      ...(bytes !== undefined ? { bytes } : {}),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(name ? { name } : {}),
      ...(origWidth !== undefined && origHeight !== undefined
        ? { originalDimensions: { width: origWidth, height: origHeight } }
        : {}),
    })
      .then((res) => {
        if (cancelled) return;
        const safeLoadedUrl = buildSafeImageDataUrl(res?.dataUrl, mediaType);
        if (safeLoadedUrl) {
          if (attachmentKey) {
            loadedRef.current = {
              key: attachmentKey,
              url: safeLoadedUrl,
              retryNonce,
            };
          }
          setResolvedUrl(safeLoadedUrl);
          setStatus("ready");
        } else {
          loadedRef.current = null;
          setStatus("error");
        }
      })
      .catch(() => {
        if (!cancelled) {
          loadedRef.current = null;
          setStatus("error");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [
    directSrc,
    attachmentId,
    mediaType,
    bytes,
    width,
    height,
    name,
    origWidth,
    origHeight,
    hostId,
    sessionId,
    loadAttachment,
    attachmentKey,
    retryNonce,
  ]);

  const tooltip = [
    name,
    width && height ? `${width}×${height}` : "",
    formatByteSize(bytes),
  ]
    .filter(Boolean)
    .join(" · ");

  if (status === "ready" && resolvedUrl) {
    return (
      <button
        type="button"
        className={`msg-user-inline-image${standalone ? " is-block" : ""}`}
        data-testid="msg-user-part-image"
        data-part-index={partIndex}
        data-part-type="image"
        data-attachment-id={attachmentId}
        title={tooltip}
        aria-label={`查看大图 ${name}`}
        onClick={() =>
          onOpenLightbox?.({
            src: resolvedUrl,
            name,
            width: origWidth ?? width,
            height: origHeight ?? height,
            bytes,
            mediaType,
          })
        }
      >
        <img
          src={resolvedUrl}
          alt={name}
          className="msg-user-inline-image-img"
        />
      </button>
    );
  }

  if (status === "loading") {
    return (
      <span
        className="msg-user-crease is-image is-loading"
        data-testid="msg-user-part-image"
        data-part-index={partIndex}
        data-part-type="image"
        data-state="loading"
        data-attachment-id={attachmentId}
        title={tooltip}
      >
        <ImageIcon size={11} aria-hidden="true" />
        <span className="msg-user-crease-label">{name || "加载图片中…"}</span>
      </span>
    );
  }

  const canRetry = Boolean(
    attachmentId && hostId && sessionId && loadAttachment,
  );
  if (canRetry) {
    return (
      <button
        type="button"
        className="msg-user-crease is-image is-error clickable"
        data-testid="msg-user-part-image"
        data-part-index={partIndex}
        data-part-type="image"
        data-state="error"
        data-attachment-id={attachmentId}
        title={tooltip ? `${tooltip} · 点击重试` : "图片加载失败 · 点击重试"}
        onClick={() => setRetryNonce((n) => n + 1)}
      >
        <AlertCircle size={11} aria-hidden="true" />
        <span className="msg-user-crease-label">{name}（点击重试）</span>
      </button>
    );
  }

  return (
    <span
      className="msg-user-crease is-image is-error"
      data-testid="msg-user-part-image"
      data-part-index={partIndex}
      data-part-type="image"
      data-state="error"
      data-attachment-id={attachmentId}
      title={tooltip}
    >
      <ImageIcon size={11} aria-hidden="true" />
      <span className="msg-user-crease-label">{name}</span>
    </span>
  );
}

const USER_BLOCK_MD_LINE_RE =
  /^[ \t]*(?:#{1,6}(?:\s|$)|`{3,}|~{3,}|>|[-*+]\s|\d+\.\s|\||(?:[-*_][ \t]*){3,}$)/;
const USER_FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;

function hasUnclosedMarkdownFence(text: string): boolean {
  let active: { readonly char: "`" | "~"; readonly length: number } | null =
    null;
  for (const line of text.split("\n")) {
    if (active !== null) {
      const trimmed = line.replace(/^ {0,3}/, "");
      if (trimmed.startsWith(active.char)) {
        let run = 0;
        while (run < trimmed.length && trimmed[run] === active.char) run += 1;
        if (run >= active.length && trimmed.slice(run).trim() === "") {
          active = null;
        }
      }
      continue;
    }
    const m = USER_FENCE_OPEN_RE.exec(line);
    if (m) {
      const marker = m[1]!;
      const info = m[2] ?? "";
      const char = marker[0] as "`" | "~";
      if (!(char === "`" && info.includes("`"))) {
        active = { char, length: marker.length };
      }
    }
  }
  return active !== null;
}

function renderInlineUserMarkdown(
  raw: string,
  onOpenFile?: (target: ParsedFileReference) => void,
  resolveImageSrc?: (rawSrc: string) => Promise<string | null>,
) {
  const lead = /^[ \t]+/.exec(raw)?.[0] ?? "";
  const trail = /[ \t]+$/.exec(raw)?.[0] ?? "";
  const core = raw.slice(lead.length, raw.length - trail.length);
  if (!core) return raw;
  return (
    <>
      {lead}
      <MarkdownBody
        content={core}
        compact
        inline
        onOpenFile={onOpenFile}
        resolveImageSrc={resolveImageSrc}
      />
      {trail}
    </>
  );
}

function UserMessageTextPart({
  text,
  partIndex,
  hasInlinePrev,
  hasInlineNext,
  lang,
  onOpenFile,
  resolveImageSrc,
}: {
  text: string;
  partIndex: number;
  hasInlinePrev: boolean;
  hasInlineNext: boolean;
  lang?: "zh" | "en";
  onOpenFile?: (target: ParsedFileReference) => void;
  resolveImageSrc?: (rawSrc: string) => Promise<string | null>;
}) {
  if (text.trim().length === 0) {
    return (
      <span
        className="msg-user-part-text msg-user-part-text-ws"
        data-testid="msg-user-part-text"
        data-part-index={partIndex}
        data-part-type="text"
      >
        {text}
      </span>
    );
  }

  const normalized = text.replace(/\r\n?/g, "\n");
  if (
    !normalized.includes("\n") &&
    !USER_BLOCK_MD_LINE_RE.test(normalized)
  ) {
    return (
      <span
        className="msg-user-part-text"
        data-testid="msg-user-part-text"
        data-part-index={partIndex}
        data-part-type="text"
      >
        {renderInlineUserMarkdown(normalized, onOpenFile, resolveImageSrc)}
      </span>
    );
  }

  let headInline = "";
  let tailInline = "";
  let rest = normalized;

  if (hasInlinePrev && !rest.startsWith("\n")) {
    const firstNl = rest.indexOf("\n");
    if (firstNl > 0) {
      const firstLine = rest.slice(0, firstNl);
      if (
        firstLine.trim().length > 0 &&
        !USER_BLOCK_MD_LINE_RE.test(firstLine)
      ) {
        headInline = firstLine;
        rest = rest.slice(firstNl + 1);
      }
    }
  }

  if (
    hasInlineNext &&
    rest.length > 0 &&
    !rest.endsWith("\n") &&
    !hasUnclosedMarkdownFence(rest)
  ) {
    const lastNl = rest.lastIndexOf("\n");
    if (lastNl >= 0) {
      const lastLine = rest.slice(lastNl + 1);
      if (
        lastLine.trim().length > 0 &&
        !USER_BLOCK_MD_LINE_RE.test(lastLine)
      ) {
        tailInline = lastLine;
        rest = rest.slice(0, lastNl);
      }
    }
  }

  const blockBody = rest.trim();

  if (!headInline && !tailInline) {
    return (
      <div
        className="msg-user-part-text msg-user-part-text-block"
        data-testid="msg-user-part-text"
        data-part-index={partIndex}
        data-part-type="text"
      >
        <MarkdownBody
          content={blockBody}
          compact
          lang={lang}
          onOpenFile={onOpenFile}
          resolveImageSrc={resolveImageSrc}
        />
      </div>
    );
  }

  return (
    <div
      className="msg-user-part-text msg-user-part-text-flow"
      data-testid="msg-user-part-text"
      data-part-index={partIndex}
      data-part-type="text"
    >
      {headInline && (
        <span className="msg-user-part-text-inline">
          {renderInlineUserMarkdown(headInline, onOpenFile, resolveImageSrc)}
        </span>
      )}
      {blockBody.length > 0 ? (
        <div className="msg-user-part-text-block">
          <MarkdownBody
            content={blockBody}
            compact
            lang={lang}
            onOpenFile={onOpenFile}
            resolveImageSrc={resolveImageSrc}
          />
        </div>
      ) : (
        headInline && normalized.endsWith("\n") && <br />
      )}
      {tailInline && (
        <span className="msg-user-part-text-inline">
          {renderInlineUserMarkdown(tailInline, onOpenFile, resolveImageSrc)}
        </span>
      )}
    </div>
  );
}

export function UserMessageContentParts({
  parts,
  mediaByReceiptId,
  hostId,
  sessionId,
  lang,
  loadAttachment,
  onOpenLightbox,
  onOpenFile,
  onOpenMediaFile,
  resolveImageSrc,
}: {
  parts: readonly MetisPromptContentPart[];
  mediaByReceiptId: ReadonlyMap<string, MessageMediaAttachment>;
  hostId?: string;
  sessionId?: string;
  lang?: "zh" | "en";
  loadAttachment?: RendererBridge["getSessionAttachment"];
  onOpenLightbox?: (img: LightboxImage) => void;
  onOpenFile?: (target: ParsedFileReference) => void;
  onOpenMediaFile?: (target: ParsedFileReference) => void;
  resolveImageSrc?: (rawSrc: string) => Promise<string | null>;
}) {
  const [expandedIndex, setExpandedIndex] = useState<number | null>(null);

  const toggleExpanded = (idx: number) => {
    setExpandedIndex((cur) => (cur === idx ? null : idx));
  };

  return (
    <div
      className="msg-user-interleaved"
      data-testid="msg-user-content-parts"
    >
      {parts.map((part, idx) => {
        if (part.type === "text") {
          const prevPart = idx > 0 ? parts[idx - 1] : undefined;
          const nextPart = idx + 1 < parts.length ? parts[idx + 1] : undefined;
          const hasInlinePrev = Boolean(
            prevPart &&
              prevPart.type !== "text" &&
              !(prevPart.type === "image" && isImageStandalone(parts, idx - 1)),
          );
          const hasInlineNext = Boolean(
            nextPart &&
              nextPart.type !== "text" &&
              !(nextPart.type === "image" && isImageStandalone(parts, idx + 1)),
          );
          return (
            <UserMessageTextPart
              key={`text-${idx}`}
              text={part.text}
              partIndex={idx}
              hasInlinePrev={hasInlinePrev}
              hasInlineNext={hasInlineNext}
              lang={lang}
              onOpenFile={onOpenFile}
              resolveImageSrc={resolveImageSrc}
            />
          );
        }

        if (part.type === "image") {
          const matchedMedia = part.receiptId
            ? mediaByReceiptId.get(part.receiptId)
            : undefined;
          return (
            <UserMessageInlineImage
              key={`img-${idx}-${part.receiptId ?? part.name}`}
              part={part}
              partIndex={idx}
              standalone={isImageStandalone(parts, idx)}
              matchedMedia={matchedMedia}
              hostId={hostId}
              sessionId={sessionId}
              loadAttachment={loadAttachment}
              onOpenLightbox={onOpenLightbox}
            />
          );
        }

        if (part.type === "pasted_text") {
          const lineCount = formatPastedLineCount(part);
          const creaseLabel = `粘贴片段 · ${lineCount} 行`;
          const isOpen = expandedIndex === idx;
          return (
            <Fragment key={`paste-${idx}`}>
              <button
                type="button"
                className={`msg-user-crease is-paste clickable${isOpen ? " open" : ""}`}
                data-testid="msg-user-part-pasted_text"
                data-part-index={idx}
                data-part-type="pasted_text"
                aria-expanded={isOpen}
                title={part.label || creaseLabel}
                onClick={() => toggleExpanded(idx)}
              >
                <ClipboardPaste size={11} aria-hidden="true" />
                <span className="msg-user-crease-label">{creaseLabel}</span>
              </button>
              {isOpen && (
                <div
                  className="msg-user-crease-preview"
                  data-testid="msg-user-crease-preview"
                  data-preview-part-index={idx}
                >
                  <div className="msg-user-crease-preview-head">
                    <span className="msg-user-crease-preview-title">
                      <ClipboardPaste size={11} aria-hidden="true" />
                      <span>{creaseLabel}</span>
                    </span>
                    <button
                      type="button"
                      className="msg-user-crease-preview-close"
                      aria-label="收起粘贴片段预览"
                      onClick={() => setExpandedIndex(null)}
                    >
                      <X size={11} />
                    </button>
                  </div>
                  <pre className="msg-user-crease-preview-code mono">
                    {part.text}
                  </pre>
                </div>
              )}
            </Fragment>
          );
        }

        if (part.type === "file_ref") {
          const displayLabel = formatFileRefDisplay(part);
          const hasSnippet = Boolean(part.snippet && part.snippet.length > 0);
          const isOpen = expandedIndex === idx;
          const openTarget = () => {
            onOpenFile?.({
              rawPath: part.path,
              ...(part.startLine !== undefined
                ? { startLine: part.startLine }
                : {}),
              ...(part.endLine !== undefined ? { endLine: part.endLine } : {}),
            });
          };

          if (hasSnippet) {
            return (
              <Fragment key={`fref-${idx}`}>
                <button
                  type="button"
                  className={`msg-user-crease is-file clickable mono${isOpen ? " open" : ""}`}
                  data-testid="msg-user-part-file_ref"
                  data-part-index={idx}
                  data-part-type="file_ref"
                  aria-expanded={isOpen}
                  title={displayLabel}
                  onClick={() => toggleExpanded(idx)}
                >
                  <FileCode2 size={11} aria-hidden="true" />
                  <span className="msg-user-crease-label">{displayLabel}</span>
                </button>
                {isOpen && (
                  <div
                    className="msg-user-crease-preview"
                    data-testid="msg-user-crease-preview"
                    data-preview-part-index={idx}
                  >
                    <div className="msg-user-crease-preview-head">
                      <span className="msg-user-crease-preview-title mono">
                        <FileCode2 size={11} aria-hidden="true" />
                        <span>{displayLabel}</span>
                      </span>
                      <span className="msg-user-crease-preview-actions">
                        {onOpenFile && (
                          <button
                            type="button"
                            className="msg-user-att-jump"
                            data-testid="msg-user-crease-open-file"
                            onClick={openTarget}
                          >
                            <CornerUpRight size={10} />
                            <span>打开</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="msg-user-crease-preview-close"
                          aria-label="收起代码片段预览"
                          onClick={() => setExpandedIndex(null)}
                        >
                          <X size={11} />
                        </button>
                      </span>
                    </div>
                    <pre className="msg-user-crease-preview-code mono">
                      {part.snippet}
                    </pre>
                  </div>
                )}
              </Fragment>
            );
          }

          if (onOpenFile) {
            return (
              <button
                key={`fref-${idx}`}
                type="button"
                className="msg-user-crease is-file clickable mono"
                data-testid="msg-user-part-file_ref"
                data-part-index={idx}
                data-part-type="file_ref"
                title={`在 Inspector 中打开 ${displayLabel}`}
                onClick={openTarget}
              >
                <FileCode2 size={11} aria-hidden="true" />
                <span className="msg-user-crease-label">{displayLabel}</span>
              </button>
            );
          }

          return (
            <span
              key={`fref-${idx}`}
              className="msg-user-crease is-file mono"
              data-testid="msg-user-part-file_ref"
              data-part-index={idx}
              data-part-type="file_ref"
              title={displayLabel}
            >
              <FileCode2 size={11} aria-hidden="true" />
              <span className="msg-user-crease-label">{displayLabel}</span>
            </span>
          );
        }

        if (part.type === "resource_link") {
          const displayLabel = part.title || part.name || part.uri;
          const filePath = extractFilePathFromUri(part.uri);
          const hasDesc = Boolean(
            part.description && part.description.trim().length > 0,
          );
          const isOpen = expandedIndex === idx;
          const canOpenLocal = Boolean(filePath && onOpenFile);

          if (hasDesc) {
            return (
              <Fragment key={`rlink-${idx}`}>
                <button
                  type="button"
                  className={`msg-user-crease is-resource clickable mono${isOpen ? " open" : ""}`}
                  data-testid="msg-user-part-resource_link"
                  data-part-index={idx}
                  data-part-type="resource_link"
                  aria-expanded={isOpen}
                  title={part.uri}
                  onClick={() => toggleExpanded(idx)}
                >
                  <Link2 size={11} aria-hidden="true" />
                  <span className="msg-user-crease-label">{displayLabel}</span>
                </button>
                {isOpen && (
                  <div
                    className="msg-user-crease-preview"
                    data-testid="msg-user-crease-preview"
                    data-preview-part-index={idx}
                  >
                    <div className="msg-user-crease-preview-head">
                      <span className="msg-user-crease-preview-title mono">
                        <Link2 size={11} aria-hidden="true" />
                        <span>{displayLabel}</span>
                      </span>
                      <span className="msg-user-crease-preview-actions">
                        {canOpenLocal && filePath && onOpenFile && (
                          <button
                            type="button"
                            className="msg-user-att-jump"
                            onClick={() => onOpenFile({ rawPath: filePath })}
                          >
                            <CornerUpRight size={10} />
                            <span>打开</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="msg-user-crease-preview-close"
                          aria-label="收起资源链接预览"
                          onClick={() => setExpandedIndex(null)}
                        >
                          <X size={11} />
                        </button>
                      </span>
                    </div>
                    <div className="msg-user-crease-preview-quote">
                      {part.description}
                    </div>
                  </div>
                )}
              </Fragment>
            );
          }

          if (canOpenLocal && filePath && onOpenFile) {
            return (
              <button
                key={`rlink-${idx}`}
                type="button"
                className="msg-user-crease is-resource clickable mono"
                data-testid="msg-user-part-resource_link"
                data-part-index={idx}
                data-part-type="resource_link"
                title={`打开 ${filePath}`}
                onClick={() => onOpenFile({ rawPath: filePath })}
              >
                <Link2 size={11} aria-hidden="true" />
                <span className="msg-user-crease-label">{displayLabel}</span>
              </button>
            );
          }

          return (
            <span
              key={`rlink-${idx}`}
              className="msg-user-crease is-resource mono"
              data-testid="msg-user-part-resource_link"
              data-part-index={idx}
              data-part-type="resource_link"
              title={part.uri}
            >
              <Link2 size={11} aria-hidden="true" />
              <span className="msg-user-crease-label">{displayLabel}</span>
            </span>
          );
        }

        if (part.type === "quote") {
          const creaseLabel =
            part.label ||
            (part.source ? `引用 · ${part.source}` : "引用片段");
          const isOpen = expandedIndex === idx;
          return (
            <Fragment key={`quote-${idx}`}>
              <button
                type="button"
                className={`msg-user-crease is-quote clickable${isOpen ? " open" : ""}`}
                data-testid="msg-user-part-quote"
                data-part-index={idx}
                data-part-type="quote"
                aria-expanded={isOpen}
                title={part.text.slice(0, 140)}
                onClick={() => toggleExpanded(idx)}
              >
                <Quote size={11} aria-hidden="true" />
                <span className="msg-user-crease-label">{creaseLabel}</span>
              </button>
              {isOpen && (
                <div
                  className="msg-user-crease-preview"
                  data-testid="msg-user-crease-preview"
                  data-preview-part-index={idx}
                >
                  <div className="msg-user-crease-preview-head">
                    <span className="msg-user-crease-preview-title">
                      <Quote size={11} aria-hidden="true" />
                      <span>{creaseLabel}</span>
                    </span>
                    <button
                      type="button"
                      className="msg-user-crease-preview-close"
                      aria-label="收起引用预览"
                      onClick={() => setExpandedIndex(null)}
                    >
                      <X size={11} />
                    </button>
                  </div>
                  <blockquote className="msg-user-crease-preview-quote">
                    {part.text}
                  </blockquote>
                </div>
              )}
            </Fragment>
          );
        }

        // part.type === "file"
        const sizeText = formatByteSize(part.sizeBytes);
        const fileLabel = part.name || "文件附件";
        const fileTitle = sizeText ? `${fileLabel} · ${sizeText}` : fileLabel;
        const openFileHandler = onOpenMediaFile ?? onOpenFile;
        if (openFileHandler && part.name) {
          return (
            <button
              key={`file-${idx}`}
              type="button"
              className="msg-user-crease is-file clickable mono"
              data-testid="msg-user-part-file"
              data-part-index={idx}
              data-part-type="file"
              title={`打开 ${fileTitle}`}
              onClick={() => openFileHandler({ rawPath: part.name })}
            >
              <Paperclip size={11} aria-hidden="true" />
              <span className="msg-user-crease-label">{fileLabel}</span>
              {sizeText && (
                <span className="msg-user-crease-meta">{sizeText}</span>
              )}
            </button>
          );
        }
        return (
          <span
            key={`file-${idx}`}
            className="msg-user-crease is-file mono"
            data-testid="msg-user-part-file"
            data-part-index={idx}
            data-part-type="file"
            title={fileTitle}
          >
            <Paperclip size={11} aria-hidden="true" />
            <span className="msg-user-crease-label">{fileLabel}</span>
            {sizeText && (
              <span className="msg-user-crease-meta">{sizeText}</span>
            )}
          </span>
        );
      })}
    </div>
  );
}
