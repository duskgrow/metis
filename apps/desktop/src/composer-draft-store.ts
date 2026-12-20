import { createHash, randomBytes } from "node:crypto";
import { promises as fsp } from "node:fs";
import { join } from "node:path";
import { resolveMetisHome } from "./config-store.js";

export const COMPOSER_DRAFT_SCHEMA_VERSION = 1 as const;
export const DEFAULT_MAX_DRAFTS = 200;
export const DEFAULT_MAX_DRAFT_TOTAL_BYTES = 50 * 1024 * 1024; // 50 MiB

const VALID_BLOB_ID_RE = /^[0-9a-f]{64}\.[a-z0-9]{1,8}$/;
const VALID_INLINE_NODE_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const FORBIDDEN_INLINE_NODE_IDS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);
const DATA_URL_BASE64_RE = /^data:([^;,]+);base64,([A-Za-z0-9+/=\s]+)$/i;
const RAW_BASE64_RE = /^[A-Za-z0-9+/=\s]+$/;

function isValidInlineNodeId(value: string): boolean {
  return (
    VALID_INLINE_NODE_ID_RE.test(value) &&
    !FORBIDDEN_INLINE_NODE_IDS.has(value)
  );
}

export type ComposerDraftAttachmentKind =
  | "file"
  | "file_snippet"
  | "paste"
  | "quote"
  | "diff_snippet"
  | "diff_comments"
  | "image"
  | "uploaded_file";

const VALID_ATTACHMENT_KINDS = new Set<ComposerDraftAttachmentKind>([
  "file",
  "file_snippet",
  "paste",
  "quote",
  "diff_snippet",
  "diff_comments",
  "image",
  "uploaded_file",
]);

const MIME_TO_EXT: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/bmp": "bmp",
  "image/svg+xml": "svg",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/markdown": "md",
  "application/json": "json",
  "text/csv": "csv",
  "text/html": "html",
  "application/xml": "xml",
  "text/xml": "xml",
  "application/yaml": "yaml",
  "application/octet-stream": "bin",
};

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
  csv: "text/csv",
  html: "text/html",
  xml: "application/xml",
  yaml: "application/yaml",
  bin: "application/octet-stream",
};

export interface DiffCommentDraft {
  readonly id: string;
  readonly filePath: string;
  readonly line: number;
  readonly endLine?: number;
  readonly side?: "old" | "new";
  readonly hunkHeader?: string;
  readonly codeExcerpt?: string;
  readonly scope?: "working-tree" | "turn";
  readonly baseSha?: string;
  readonly turn?: number;
  readonly body: string;
}

export interface ComposerDraftAttachment {
  readonly id: string;
  readonly kind: ComposerDraftAttachmentKind;
  readonly label: string;
  readonly detail?: string;
  readonly count?: number;
  readonly content?: string;
  readonly filePath?: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly side?: "old" | "new";
  readonly hunkHeader?: string;
  readonly scope?: "working-tree" | "turn";
  readonly baseSha?: string;
  readonly turn?: number;
  readonly focusText?: string;
  readonly truncated?: boolean;
  readonly sourceMessageId?: string;
  readonly sourceRole?: "user" | "assistant" | "tool";
  readonly sourceTurnIndex?: number;
  readonly comments?: readonly DiffCommentDraft[];
  readonly mediaType?: string;
  readonly dataBase64?: string;
  readonly previewUrl?: string;
  readonly dataUrl?: string;
  readonly bytes?: number;
  readonly width?: number;
  readonly height?: number;
  readonly fileName?: string;
}

export interface PersistedComposerAttachment
  extends Omit<
    ComposerDraftAttachment,
    "dataBase64" | "previewUrl" | "dataUrl"
  > {
  readonly blobId?: string;
  readonly previewBlobId?: string;
  readonly hasPreviewUrl?: boolean;
  readonly hasDataUrl?: boolean;
}

export type ComposerDraftInlineNodeKind =
  | "pasted_text"
  | "image"
  | "file_ref"
  | "quote"
  | "diff_snippet"
  | "directory";

export type ComposerDraftInlineNode =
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

export type PersistedComposerInlineNode =
  | Exclude<ComposerDraftInlineNode, { readonly kind: "image" }>
  | {
      readonly id: string;
      readonly kind: "image";
      readonly name: string;
      readonly mimeType: string;
      readonly sizeBytes: number;
      readonly width?: number;
      readonly height?: number;
      readonly blobId?: string;
      readonly previewBlobId?: string;
      readonly hasPreviewUrl?: boolean;
    };

export interface ComposerDraftPayload {
  readonly text: string;
  readonly attachments: readonly ComposerDraftAttachment[];
  readonly comments: readonly DiffCommentDraft[];
  readonly inlineNodes?: Readonly<Record<string, ComposerDraftInlineNode>>;
  readonly updatedAt?: number;
}

export interface ComposerDraftEntry {
  readonly schemaVersion: 1;
  readonly hostId: string;
  readonly draftKey: string;
  readonly updatedAt: number;
  readonly text: string;
  readonly attachments: readonly ComposerDraftAttachment[];
  readonly comments: readonly DiffCommentDraft[];
  readonly inlineNodes?: Readonly<Record<string, ComposerDraftInlineNode>>;
}

export interface PersistedComposerDraftEntry {
  readonly schemaVersion: 1;
  readonly hostId: string;
  readonly draftKey: string;
  readonly updatedAt: number;
  readonly text: string;
  readonly attachments: readonly PersistedComposerAttachment[];
  readonly comments: readonly DiffCommentDraft[];
  readonly inlineNodes?: Readonly<Record<string, PersistedComposerInlineNode>>;
}

export interface ComposerDraftWriteRequest extends ComposerDraftPayload {
  readonly hostId: string;
  readonly draftKey: string;
}

export interface ComposerDraftKeyInfo {
  readonly hostId: string;
  readonly draftKey: string;
  readonly updatedAt: number;
}

export interface ComposerDraftStoreOptions {
  readonly metisHome?: string;
  readonly maxDrafts?: number;
  readonly maxTotalBytes?: number;
  readonly now?: () => number;
}

interface DiskDraftIndexItem {
  readonly fileName: string;
  readonly filePath: string;
  readonly hostId: string;
  readonly draftKey: string;
  readonly updatedAt: number;
  readonly jsonBytes: number;
  readonly blobIds: ReadonlySet<string>;
}

interface DiskDraftIndex {
  readonly drafts: Map<string, DiskDraftIndexItem>;
  readonly blobs: Map<string, number>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0
    ? value
    : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function parseBase64DataUrl(
  raw: string | undefined,
): { readonly mediaType: string; readonly base64: string } | null {
  if (!raw) return null;
  const match = DATA_URL_BASE64_RE.exec(raw.trim());
  if (!match) return null;
  const mediaType = match[1]!.split(";")[0]?.trim().toLowerCase() ?? "";
  const base64 = match[2]!.replace(/\s+/g, "");
  if (!mediaType || !base64) return null;
  return { mediaType, base64 };
}

function normalizeRawBase64(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || !RAW_BASE64_RE.test(trimmed)) return null;
  const clean = trimmed.replace(/\s+/g, "");
  return clean.length > 0 ? clean : null;
}

function resolveBlobExtension(mediaType?: string, fileName?: string): string {
  const normMime = mediaType?.split(";")[0]?.trim().toLowerCase();
  if (normMime && MIME_TO_EXT[normMime]) {
    return MIME_TO_EXT[normMime]!;
  }
  if (fileName) {
    const base = fileName.split(/[\\/]/).pop() ?? "";
    const dot = base.lastIndexOf(".");
    if (dot > 0 && dot < base.length - 1) {
      const candidate = base.slice(dot + 1).toLowerCase();
      if (/^[a-z0-9]{1,8}$/.test(candidate)) {
        return candidate;
      }
    }
  }
  return "bin";
}

function inferMimeFromBlobId(blobId: string): string {
  const dot = blobId.lastIndexOf(".");
  if (dot >= 0 && dot < blobId.length - 1) {
    const ext = blobId.slice(dot + 1).toLowerCase();
    if (EXT_TO_MIME[ext]) return EXT_TO_MIME[ext]!;
  }
  return "application/octet-stream";
}

export function composerDraftKeyHash(hostId: string, draftKey: string): string {
  return createHash("sha256")
    .update(`${hostId}\0${draftKey}`, "utf8")
    .digest("hex")
    .slice(0, 32);
}

export function sanitizeDiffCommentDraft(raw: unknown): DiffCommentDraft | null {
  if (!isRecord(raw)) return null;
  const id = nonEmptyString(raw.id);
  const filePath = nonEmptyString(raw.filePath);
  const line = finiteNumber(raw.line);
  const body = optionalString(raw.body);
  if (!id || !filePath || line === undefined || body === undefined) return null;

  const endLine = finiteNumber(raw.endLine);
  const side =
    raw.side === "old" || raw.side === "new" ? raw.side : undefined;
  const hunkHeader = optionalString(raw.hunkHeader);
  const codeExcerpt = optionalString(raw.codeExcerpt);
  const scope =
    raw.scope === "working-tree" || raw.scope === "turn"
      ? raw.scope
      : undefined;
  const baseSha = optionalString(raw.baseSha);
  const turn = finiteNumber(raw.turn);

  return {
    id,
    filePath,
    line,
    ...(endLine !== undefined ? { endLine } : {}),
    ...(side !== undefined ? { side } : {}),
    ...(hunkHeader !== undefined ? { hunkHeader } : {}),
    ...(codeExcerpt !== undefined ? { codeExcerpt } : {}),
    ...(scope !== undefined ? { scope } : {}),
    ...(baseSha !== undefined ? { baseSha } : {}),
    ...(turn !== undefined ? { turn } : {}),
    body,
  };
}

function sanitizeAttachmentCommon(
  raw: Record<string, unknown>,
): Omit<
  PersistedComposerAttachment,
  "blobId" | "previewBlobId" | "hasPreviewUrl" | "hasDataUrl"
> | null {
  const id = nonEmptyString(raw.id);
  const kind = raw.kind;
  const label = optionalString(raw.label);
  if (
    !id ||
    typeof kind !== "string" ||
    !VALID_ATTACHMENT_KINDS.has(kind as ComposerDraftAttachmentKind) ||
    label === undefined
  ) {
    return null;
  }

  const detail = optionalString(raw.detail);
  const count = finiteNumber(raw.count);
  const content = optionalString(raw.content);
  const filePath = optionalString(raw.filePath);
  const startLine = finiteNumber(raw.startLine);
  const endLine = finiteNumber(raw.endLine);
  const side =
    raw.side === "old" || raw.side === "new" ? raw.side : undefined;
  const hunkHeader = optionalString(raw.hunkHeader);
  const scope =
    raw.scope === "working-tree" || raw.scope === "turn"
      ? raw.scope
      : undefined;
  const baseSha = optionalString(raw.baseSha);
  const turn = finiteNumber(raw.turn);
  const focusText = optionalString(raw.focusText);
  const truncated =
    typeof raw.truncated === "boolean" ? raw.truncated : undefined;
  const sourceMessageId = optionalString(raw.sourceMessageId);
  const sourceRole =
    raw.sourceRole === "user" ||
    raw.sourceRole === "assistant" ||
    raw.sourceRole === "tool"
      ? raw.sourceRole
      : undefined;
  const sourceTurnIndex = finiteNumber(raw.sourceTurnIndex);

  let comments: DiffCommentDraft[] | undefined;
  if (Array.isArray(raw.comments)) {
    comments = [];
    for (const item of raw.comments) {
      const sanitized = sanitizeDiffCommentDraft(item);
      if (sanitized) comments.push(sanitized);
    }
  }

  const mediaType = optionalString(raw.mediaType);
  const bytes = finiteNumber(raw.bytes);
  const width = finiteNumber(raw.width);
  const height = finiteNumber(raw.height);
  const fileName = optionalString(raw.fileName);

  return {
    id,
    kind: kind as ComposerDraftAttachmentKind,
    label,
    ...(detail !== undefined ? { detail } : {}),
    ...(count !== undefined ? { count } : {}),
    ...(content !== undefined ? { content } : {}),
    ...(filePath !== undefined ? { filePath } : {}),
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(side !== undefined ? { side } : {}),
    ...(hunkHeader !== undefined ? { hunkHeader } : {}),
    ...(scope !== undefined ? { scope } : {}),
    ...(baseSha !== undefined ? { baseSha } : {}),
    ...(turn !== undefined ? { turn } : {}),
    ...(focusText !== undefined ? { focusText } : {}),
    ...(truncated !== undefined ? { truncated } : {}),
    ...(sourceMessageId !== undefined ? { sourceMessageId } : {}),
    ...(sourceRole !== undefined ? { sourceRole } : {}),
    ...(sourceTurnIndex !== undefined ? { sourceTurnIndex } : {}),
    ...(comments !== undefined ? { comments } : {}),
    ...(mediaType !== undefined ? { mediaType } : {}),
    ...(bytes !== undefined ? { bytes } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(fileName !== undefined ? { fileName } : {}),
  };
}

export function sanitizeComposerDraftAttachment(
  raw: unknown,
): ComposerDraftAttachment | null {
  if (!isRecord(raw)) return null;
  const base = sanitizeAttachmentCommon(raw);
  if (!base) return null;
  const dataBase64 = optionalString(raw.dataBase64);
  const previewUrl = optionalString(raw.previewUrl);
  const dataUrl = optionalString(raw.dataUrl);
  return {
    ...base,
    ...(dataBase64 !== undefined ? { dataBase64 } : {}),
    ...(previewUrl !== undefined ? { previewUrl } : {}),
    ...(dataUrl !== undefined ? { dataUrl } : {}),
  };
}

export function sanitizePersistedComposerAttachment(
  raw: unknown,
): PersistedComposerAttachment | null {
  if (!isRecord(raw)) return null;
  const base = sanitizeAttachmentCommon(raw);
  if (!base) return null;

  let blobId: string | undefined;
  if (raw.blobId !== undefined) {
    if (typeof raw.blobId !== "string" || !VALID_BLOB_ID_RE.test(raw.blobId)) {
      return null;
    }
    blobId = raw.blobId;
  }

  let previewBlobId: string | undefined;
  if (raw.previewBlobId !== undefined) {
    if (
      typeof raw.previewBlobId !== "string" ||
      !VALID_BLOB_ID_RE.test(raw.previewBlobId)
    ) {
      return null;
    }
    previewBlobId = raw.previewBlobId;
  }

  const hasPreviewUrl =
    typeof raw.hasPreviewUrl === "boolean" ? raw.hasPreviewUrl : undefined;
  const hasDataUrl =
    typeof raw.hasDataUrl === "boolean" ? raw.hasDataUrl : undefined;

  return {
    ...base,
    ...(blobId !== undefined ? { blobId } : {}),
    ...(previewBlobId !== undefined ? { previewBlobId } : {}),
    ...(hasPreviewUrl !== undefined ? { hasPreviewUrl } : {}),
    ...(hasDataUrl !== undefined ? { hasDataUrl } : {}),
  };
}

export function sanitizeComposerDraftInlineNode(
  raw: unknown,
  expectedId?: string,
): ComposerDraftInlineNode | null {
  if (!isRecord(raw)) return null;
  const id = nonEmptyString(raw.id);
  if (!id || !isValidInlineNodeId(id)) return null;
  if (expectedId !== undefined && id !== expectedId) return null;

  switch (raw.kind) {
    case "pasted_text": {
      const label = optionalString(raw.label);
      const text = optionalString(raw.text);
      const lineCount = finiteNumber(raw.lineCount);
      if (label === undefined || text === undefined || lineCount === undefined || lineCount < 0) {
        return null;
      }
      return {
        id,
        kind: "pasted_text",
        label,
        text,
        lineCount: Math.trunc(lineCount),
      };
    }
    case "image": {
      const name = optionalString(raw.name);
      const mimeType = nonEmptyString(raw.mimeType);
      const sizeBytes = finiteNumber(raw.sizeBytes);
      if (name === undefined || !mimeType || sizeBytes === undefined || sizeBytes < 0) {
        return null;
      }
      const dataBase64 = optionalString(raw.dataBase64);
      const previewUrl = optionalString(raw.previewUrl);
      const width = finiteNumber(raw.width);
      const height = finiteNumber(raw.height);
      return {
        id,
        kind: "image",
        name,
        mimeType,
        ...(dataBase64 !== undefined ? { dataBase64 } : {}),
        ...(previewUrl !== undefined ? { previewUrl } : {}),
        sizeBytes: Math.trunc(sizeBytes),
        ...(width !== undefined && width > 0 ? { width: Math.trunc(width) } : {}),
        ...(height !== undefined && height > 0 ? { height: Math.trunc(height) } : {}),
      };
    }
    case "file_ref": {
      const path = nonEmptyString(raw.path);
      const label = optionalString(raw.label);
      if (!path || label === undefined) return null;
      const startLine = finiteNumber(raw.startLine);
      const endLine = finiteNumber(raw.endLine);
      const snippet = optionalString(raw.snippet);
      return {
        id,
        kind: "file_ref",
        path,
        label,
        ...(startLine !== undefined ? { startLine: Math.trunc(startLine) } : {}),
        ...(endLine !== undefined ? { endLine: Math.trunc(endLine) } : {}),
        ...(snippet !== undefined ? { snippet } : {}),
      };
    }
    case "quote": {
      const text = optionalString(raw.text);
      const label = optionalString(raw.label);
      if (text === undefined || label === undefined) return null;
      const source = optionalString(raw.source);
      return {
        id,
        kind: "quote",
        text,
        label,
        ...(source !== undefined ? { source } : {}),
      };
    }
    case "diff_snippet": {
      const path = nonEmptyString(raw.path);
      const label = optionalString(raw.label);
      const text = optionalString(raw.text);
      if (!path || label === undefined || text === undefined) return null;
      const startLine = finiteNumber(raw.startLine);
      const endLine = finiteNumber(raw.endLine);
      return {
        id,
        kind: "diff_snippet",
        path,
        label,
        text,
        ...(startLine !== undefined ? { startLine: Math.trunc(startLine) } : {}),
        ...(endLine !== undefined ? { endLine: Math.trunc(endLine) } : {}),
      };
    }
    case "directory": {
      const path = nonEmptyString(raw.path);
      const label = optionalString(raw.label);
      if (!path || label === undefined) return null;
      return {
        id,
        kind: "directory",
        path,
        label,
      };
    }
    default:
      return null;
  }
}

export function sanitizePersistedComposerInlineNode(
  raw: unknown,
  expectedId?: string,
): PersistedComposerInlineNode | null {
  if (!isRecord(raw)) return null;
  if (raw.kind !== "image") {
    const base = sanitizeComposerDraftInlineNode(raw, expectedId);
    if (!base || base.kind === "image") return null;
    return base;
  }
  const id = nonEmptyString(raw.id);
  if (!id || !isValidInlineNodeId(id)) return null;
  if (expectedId !== undefined && id !== expectedId) return null;
  const name = optionalString(raw.name);
  const mimeType = nonEmptyString(raw.mimeType);
  const sizeBytes = finiteNumber(raw.sizeBytes);
  if (name === undefined || !mimeType || sizeBytes === undefined || sizeBytes < 0) {
    return null;
  }
  let blobId: string | undefined;
  if (raw.blobId !== undefined) {
    if (typeof raw.blobId !== "string" || !VALID_BLOB_ID_RE.test(raw.blobId)) {
      return null;
    }
    blobId = raw.blobId;
  }
  let previewBlobId: string | undefined;
  if (raw.previewBlobId !== undefined) {
    if (
      typeof raw.previewBlobId !== "string" ||
      !VALID_BLOB_ID_RE.test(raw.previewBlobId)
    ) {
      return null;
    }
    previewBlobId = raw.previewBlobId;
  }
  const hasPreviewUrl =
    typeof raw.hasPreviewUrl === "boolean" ? raw.hasPreviewUrl : undefined;
  const width = finiteNumber(raw.width);
  const height = finiteNumber(raw.height);
  return {
    id,
    kind: "image",
    name,
    mimeType,
    sizeBytes: Math.trunc(sizeBytes),
    ...(width !== undefined && width > 0 ? { width: Math.trunc(width) } : {}),
    ...(height !== undefined && height > 0 ? { height: Math.trunc(height) } : {}),
    ...(blobId !== undefined ? { blobId } : {}),
    ...(previewBlobId !== undefined ? { previewBlobId } : {}),
    ...(hasPreviewUrl !== undefined ? { hasPreviewUrl } : {}),
  };
}

function sanitizeInlineNodeMap<T>(
  raw: unknown,
  sanitizeItem: (value: unknown, key: string) => T | null,
): Record<string, T> | undefined | null {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) return null;
  const out: Record<string, T> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (!isValidInlineNodeId(key)) return null;
    const sanitized = sanitizeItem(value, key);
    if (!sanitized) return null;
    out[key] = sanitized;
    count += 1;
  }
  return count > 0 ? out : undefined;
}

export function sanitizePersistedDraftEntry(
  raw: unknown,
  expectedHostId?: string,
  expectedDraftKey?: string,
): PersistedComposerDraftEntry | null {
  if (!isRecord(raw)) return null;
  if (raw.schemaVersion !== COMPOSER_DRAFT_SCHEMA_VERSION) return null;

  const hostId = nonEmptyString(raw.hostId);
  const draftKey = nonEmptyString(raw.draftKey);
  if (!hostId || !draftKey) return null;
  if (expectedHostId !== undefined && hostId !== expectedHostId) return null;
  if (expectedDraftKey !== undefined && draftKey !== expectedDraftKey) {
    return null;
  }

  const updatedAt = finiteNumber(raw.updatedAt);
  if (updatedAt === undefined) return null;

  if (typeof raw.text !== "string") return null;
  if (!Array.isArray(raw.attachments) || !Array.isArray(raw.comments)) {
    return null;
  }

  const attachments: PersistedComposerAttachment[] = [];
  for (const item of raw.attachments) {
    const sanitized = sanitizePersistedComposerAttachment(item);
    if (!sanitized) return null;
    attachments.push(sanitized);
  }

  const comments: DiffCommentDraft[] = [];
  for (const item of raw.comments) {
    const sanitized = sanitizeDiffCommentDraft(item);
    if (!sanitized) return null;
    comments.push(sanitized);
  }

  const inlineNodes = sanitizeInlineNodeMap(
    raw.inlineNodes,
    sanitizePersistedComposerInlineNode,
  );
  if (inlineNodes === null) return null;

  return {
    schemaVersion: COMPOSER_DRAFT_SCHEMA_VERSION,
    hostId,
    draftKey,
    updatedAt,
    text: raw.text,
    attachments,
    comments,
    ...(inlineNodes !== undefined ? { inlineNodes } : {}),
  };
}

export function sanitizeComposerDraftWriteRequest(
  raw: unknown,
): ComposerDraftWriteRequest | null {
  if (!isRecord(raw)) return null;
  const hostId = nonEmptyString(raw.hostId);
  const draftKey = nonEmptyString(raw.draftKey);
  if (!hostId || !draftKey) return null;
  if (typeof raw.text !== "string") return null;
  if (!Array.isArray(raw.attachments) || !Array.isArray(raw.comments)) {
    return null;
  }

  const attachments: ComposerDraftAttachment[] = [];
  for (const item of raw.attachments) {
    const sanitized = sanitizeComposerDraftAttachment(item);
    if (!sanitized) return null;
    attachments.push(sanitized);
  }

  const comments: DiffCommentDraft[] = [];
  for (const item of raw.comments) {
    const sanitized = sanitizeDiffCommentDraft(item);
    if (!sanitized) return null;
    comments.push(sanitized);
  }

  const inlineNodes = sanitizeInlineNodeMap(
    raw.inlineNodes,
    sanitizeComposerDraftInlineNode,
  );
  if (inlineNodes === null) return null;

  const updatedAt = finiteNumber(raw.updatedAt);
  return {
    hostId,
    draftKey,
    text: raw.text,
    attachments,
    comments,
    ...(inlineNodes !== undefined ? { inlineNodes } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

function collectBlobIdsFromDraft(
  attachments: readonly PersistedComposerAttachment[],
  inlineNodes?: Readonly<Record<string, PersistedComposerInlineNode>>,
): Set<string> {
  const ids = new Set<string>();
  for (const att of attachments) {
    if (att.blobId) ids.add(att.blobId);
    if (att.previewBlobId) ids.add(att.previewBlobId);
  }
  if (inlineNodes) {
    for (const node of Object.values(inlineNodes)) {
      if (node.kind === "image") {
        if (node.blobId) ids.add(node.blobId);
        if (node.previewBlobId) ids.add(node.previewBlobId);
      }
    }
  }
  return ids;
}

function isEmptyDraft(
  text: string,
  attachments: readonly unknown[],
  comments: readonly unknown[],
  inlineNodes?: Readonly<Record<string, unknown>>,
): boolean {
  return (
    text.trim().length === 0 &&
    attachments.length === 0 &&
    comments.length === 0 &&
    (!inlineNodes || Object.keys(inlineNodes).length === 0)
  );
}

/**
 * Persistent, bounded, fail-closed disk store for unsent composer drafts
 * (text, attachments with externalized binary blobs, and diff comments),
 * stored strictly under `<METIS_HOME>/drafts/` (ADR 0006).
 */
export class ComposerDraftStore {
  private readonly dir: string;
  private readonly blobsDir: string;
  private readonly maxDrafts: number;
  private readonly maxTotalBytes: number;
  private readonly now: () => number;
  private mutationQueue: Promise<void> = Promise.resolve();
  private diskIndex: DiskDraftIndex | null = null;

  constructor(opts?: ComposerDraftStoreOptions) {
    const metisHome = opts?.metisHome ?? resolveMetisHome();
    this.dir = join(metisHome, "drafts");
    this.blobsDir = join(this.dir, "blobs");
    this.maxDrafts = Math.max(
      1,
      Math.floor(opts?.maxDrafts ?? DEFAULT_MAX_DRAFTS),
    );
    this.maxTotalBytes = Math.max(
      1,
      Math.floor(opts?.maxTotalBytes ?? DEFAULT_MAX_DRAFT_TOTAL_BYTES),
    );
    this.now = opts?.now ?? (() => Date.now());
  }

  get rootDir(): string {
    return this.dir;
  }

  get blobRootDir(): string {
    return this.blobsDir;
  }

  filePathFor(hostId: string, draftKey: string): string {
    const hash = composerDraftKeyHash(hostId, draftKey);
    return join(this.dir, `${hash}.json`);
  }

  blobPathFor(blobId: string): string {
    if (!VALID_BLOB_ID_RE.test(blobId)) {
      throw new Error(`Invalid blobId: ${blobId}`);
    }
    return join(this.blobsDir, blobId);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.mutationQueue.then(fn, fn);
    this.mutationQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private async checkDirSafety(
    dirPath: string,
  ): Promise<"ok" | "missing" | "unsafe"> {
    try {
      const st = await fsp.lstat(dirPath);
      if (st.isSymbolicLink() || !st.isDirectory()) return "unsafe";
      return "ok";
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") return "missing";
      return "unsafe";
    }
  }

  private async ensureSafeDir(dirPath: string): Promise<boolean> {
    const status = await this.checkDirSafety(dirPath);
    if (status === "unsafe") return false;
    if (status === "missing") {
      try {
        await fsp.mkdir(dirPath, { recursive: true, mode: 0o700 });
      } catch {
        return false;
      }
      return (await this.checkDirSafety(dirPath)) === "ok";
    }
    return true;
  }

  /**
   * Unlink only if `lstat` confirms the path is a regular non-symlink file.
   * Never follows or unlinks symlinks/junctions or directories.
   */
  private async safeUnlinkRegularFile(filePath: string): Promise<boolean> {
    try {
      const st = await fsp.lstat(filePath);
      if (st.isSymbolicLink() || !st.isFile()) return false;
      await fsp.unlink(filePath);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Read a UTF-8 file only if `lstat` confirms it is a regular non-symlink file.
   */
  private async safeReadUtf8File(
    filePath: string,
  ): Promise<{ readonly status: "ok"; readonly text: string } | { readonly status: "missing" | "unsafe" | "error" }> {
    try {
      const st = await fsp.lstat(filePath);
      if (st.isSymbolicLink() || !st.isFile()) return { status: "unsafe" };
      const text = await fsp.readFile(filePath, "utf8");
      return { status: "ok", text };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") return { status: "missing" };
      return { status: "error" };
    }
  }

  /**
   * Read and integrity-check a content-addressed blob only if `lstat` confirms
   * neither the blobs dir nor the blob file is a symlink.
   */
  private async safeReadVerifiedBlob(blobId: string): Promise<Buffer | null> {
    if (!VALID_BLOB_ID_RE.test(blobId)) return null;
    if ((await this.checkDirSafety(this.dir)) !== "ok") return null;
    if ((await this.checkDirSafety(this.blobsDir)) !== "ok") return null;
    const blobPath = join(this.blobsDir, blobId);
    try {
      const st = await fsp.lstat(blobPath);
      if (st.isSymbolicLink() || !st.isFile()) return null;
      const buf = await fsp.readFile(blobPath);
      const actualHash = createHash("sha256").update(buf).digest("hex");
      const expectedHash = blobId.slice(0, 64);
      if (actualHash !== expectedHash) return null;
      return buf;
    } catch {
      return null;
    }
  }

  /**
   * Atomically write a regular file with 0600 permissions, refusing to overwrite
   * a symlink or non-regular file at `targetPath`.
   */
  private async atomicWriteFile(
    targetPath: string,
    tmpPath: string,
    content: string | Buffer,
  ): Promise<boolean> {
    try {
      const existing = await fsp.lstat(targetPath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        return false;
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") return false;
    }

    try {
      if (typeof content === "string") {
        await fsp.writeFile(tmpPath, content, {
          encoding: "utf8",
          mode: 0o600,
          flag: "wx",
        });
      } else {
        await fsp.writeFile(tmpPath, content, { mode: 0o600, flag: "wx" });
      }
      await fsp.rename(tmpPath, targetPath);
      return true;
    } catch {
      await this.safeUnlinkRegularFile(tmpPath);
      return false;
    }
  }

  private async ensureBlobPersistedLocked(
    blobId: string,
    buf: Buffer,
  ): Promise<boolean> {
    if (!VALID_BLOB_ID_RE.test(blobId)) return false;
    if (!(await this.ensureSafeDir(this.blobsDir))) return false;
    const targetPath = join(this.blobsDir, blobId);
    try {
      const existing = await fsp.lstat(targetPath);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        return false;
      }
      // Content-addressed dedup: verify existing blob matches size & hash.
      if (existing.size === buf.length) {
        const onDisk = await fsp.readFile(targetPath);
        const diskHash = createHash("sha256").update(onDisk).digest("hex");
        if (diskHash === blobId.slice(0, 64)) {
          return true;
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") return false;
    }

    const tmpPath = join(
      this.blobsDir,
      `${blobId}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`,
    );
    return this.atomicWriteFile(targetPath, tmpPath, buf);
  }

  private externalizeDraftPayloads(
    attachments: readonly ComposerDraftAttachment[],
    inlineNodes?: Readonly<Record<string, ComposerDraftInlineNode>>,
  ): {
    readonly persistedAttachments: PersistedComposerAttachment[];
    readonly persistedInlineNodes?: Record<string, PersistedComposerInlineNode>;
    readonly blobs: Map<string, Buffer>;
  } {
    const persistedAttachments: PersistedComposerAttachment[] = [];
    const blobs = new Map<string, Buffer>();

    const registerBlob = (
      buf: Buffer,
      mediaType?: string,
      fileName?: string,
    ): string => {
      const sha256 = createHash("sha256").update(buf).digest("hex");
      const ext = resolveBlobExtension(mediaType, fileName);
      const blobId = `${sha256}.${ext}`;
      if (!blobs.has(blobId)) {
        blobs.set(blobId, buf);
      }
      return blobId;
    };

    for (const att of attachments) {
      const { dataBase64, previewUrl, dataUrl, ...rest } = att;
      const parsedDataBase64Url = parseBase64DataUrl(dataBase64);
      const parsedPreview = parseBase64DataUrl(previewUrl);
      const parsedDataUrl = parseBase64DataUrl(dataUrl);
      const cleanRawBase64 = parsedDataBase64Url
        ? parsedDataBase64Url.base64
        : normalizeRawBase64(dataBase64);

      let primaryBuf: Buffer | null = null;
      let effectiveMediaType = rest.mediaType;

      if (cleanRawBase64) {
        primaryBuf = Buffer.from(cleanRawBase64, "base64");
        if (!effectiveMediaType) {
          effectiveMediaType =
            parsedDataBase64Url?.mediaType ??
            parsedPreview?.mediaType ??
            parsedDataUrl?.mediaType;
        }
      } else if (parsedPreview) {
        primaryBuf = Buffer.from(parsedPreview.base64, "base64");
        if (!effectiveMediaType) effectiveMediaType = parsedPreview.mediaType;
      } else if (parsedDataUrl) {
        primaryBuf = Buffer.from(parsedDataUrl.base64, "base64");
        if (!effectiveMediaType) effectiveMediaType = parsedDataUrl.mediaType;
      }

      if (!primaryBuf) {
        persistedAttachments.push({
          ...rest,
          ...(effectiveMediaType !== undefined
            ? { mediaType: effectiveMediaType }
            : {}),
        });
        continue;
      }

      const blobId = registerBlob(primaryBuf, effectiveMediaType, rest.fileName);

      // If previewUrl carries distinct bytes from dataBase64, store separately;
      // otherwise reconstruct from primary blob on read.
      let previewBlobId: string | undefined;
      if (parsedPreview && cleanRawBase64) {
        const previewBuf = Buffer.from(parsedPreview.base64, "base64");
        if (!previewBuf.equals(primaryBuf)) {
          previewBlobId = registerBlob(
            previewBuf,
            parsedPreview.mediaType || effectiveMediaType,
            rest.fileName,
          );
        }
      }

      persistedAttachments.push({
        ...rest,
        ...(effectiveMediaType !== undefined
          ? { mediaType: effectiveMediaType }
          : {}),
        blobId,
        ...(previewBlobId ? { previewBlobId } : {}),
        ...(parsedPreview ? { hasPreviewUrl: true } : {}),
        ...(parsedDataUrl ? { hasDataUrl: true } : {}),
      });
    }

    let persistedInlineNodes: Record<string, PersistedComposerInlineNode> | undefined;
    if (inlineNodes && Object.keys(inlineNodes).length > 0) {
      persistedInlineNodes = {};
      for (const [id, node] of Object.entries(inlineNodes)) {
        if (node.kind !== "image") {
          persistedInlineNodes[id] = node;
          continue;
        }
        const { dataBase64, previewUrl, ...rest } = node;
        const parsedDataBase64Url = parseBase64DataUrl(dataBase64);
        const parsedPreview = parseBase64DataUrl(previewUrl);
        const cleanRawBase64 = parsedDataBase64Url
          ? parsedDataBase64Url.base64
          : normalizeRawBase64(dataBase64);

        let primaryBuf: Buffer | null = null;
        let effectiveMimeType = rest.mimeType;

        if (cleanRawBase64) {
          primaryBuf = Buffer.from(cleanRawBase64, "base64");
          if (!effectiveMimeType) {
            effectiveMimeType =
              parsedDataBase64Url?.mediaType ?? parsedPreview?.mediaType ?? "image/png";
          }
        } else if (parsedPreview) {
          primaryBuf = Buffer.from(parsedPreview.base64, "base64");
          if (!effectiveMimeType) effectiveMimeType = parsedPreview.mediaType;
        }

        if (!primaryBuf) {
          persistedInlineNodes[id] = {
            ...rest,
            mimeType: effectiveMimeType,
          };
          continue;
        }

        const blobId = registerBlob(primaryBuf, effectiveMimeType, rest.name);
        let previewBlobId: string | undefined;
        if (parsedPreview && cleanRawBase64) {
          const previewBuf = Buffer.from(parsedPreview.base64, "base64");
          if (!previewBuf.equals(primaryBuf)) {
            previewBlobId = registerBlob(
              previewBuf,
              parsedPreview.mediaType || effectiveMimeType,
              rest.name,
            );
          }
        }

        persistedInlineNodes[id] = {
          ...rest,
          mimeType: effectiveMimeType,
          blobId,
          ...(previewBlobId ? { previewBlobId } : {}),
          ...(parsedPreview ? { hasPreviewUrl: true } : {}),
        };
      }
    }

    return { persistedAttachments, persistedInlineNodes, blobs };
  }

  private async rehydrateInlineNodes(
    persisted: Readonly<Record<string, PersistedComposerInlineNode>> | undefined,
  ): Promise<Record<string, ComposerDraftInlineNode> | undefined | null> {
    if (!persisted || Object.keys(persisted).length === 0) return undefined;
    const rehydrated: Record<string, ComposerDraftInlineNode> = {};
    for (const [id, node] of Object.entries(persisted)) {
      if (node.kind !== "image") {
        rehydrated[id] = node;
        continue;
      }
      const { blobId, previewBlobId, hasPreviewUrl, ...rest } = node;
      if (!blobId) {
        rehydrated[id] = rest;
        continue;
      }
      const buf = await this.safeReadVerifiedBlob(blobId);
      if (!buf) return null;
      const base64 = buf.toString("base64");
      const mimeType = rest.mimeType || inferMimeFromBlobId(blobId);
      let previewUrl: string | undefined;
      if (previewBlobId) {
        const prevBuf = await this.safeReadVerifiedBlob(previewBlobId);
        if (!prevBuf) return null;
        const prevMime = inferMimeFromBlobId(previewBlobId);
        previewUrl = `data:${prevMime};base64,${prevBuf.toString("base64")}`;
      } else if (hasPreviewUrl || mimeType.startsWith("image/")) {
        previewUrl = `data:${mimeType};base64,${base64}`;
      }
      rehydrated[id] = {
        ...rest,
        mimeType,
        dataBase64: base64,
        ...(previewUrl !== undefined ? { previewUrl } : {}),
      };
    }
    return rehydrated;
  }

  private async rehydrateAttachments(
    persisted: readonly PersistedComposerAttachment[],
  ): Promise<ComposerDraftAttachment[] | null> {
    const rehydrated: ComposerDraftAttachment[] = [];
    for (const att of persisted) {
      const { blobId, previewBlobId, hasPreviewUrl, hasDataUrl, ...rest } = att;
      if (!blobId) {
        rehydrated.push(rest);
        continue;
      }

      const buf = await this.safeReadVerifiedBlob(blobId);
      if (!buf) return null;

      const base64 = buf.toString("base64");
      const mediaType = rest.mediaType ?? inferMimeFromBlobId(blobId);
      let previewUrl: string | undefined;
      if (previewBlobId) {
        const prevBuf = await this.safeReadVerifiedBlob(previewBlobId);
        if (!prevBuf) return null;
        const prevMime = inferMimeFromBlobId(previewBlobId);
        previewUrl = `data:${prevMime};base64,${prevBuf.toString("base64")}`;
      } else if (hasPreviewUrl || rest.kind === "image") {
        previewUrl = `data:${mediaType};base64,${base64}`;
      }

      const dataUrl = hasDataUrl
        ? `data:${mediaType};base64,${base64}`
        : undefined;

      rehydrated.push({
        ...rest,
        ...(rest.mediaType === undefined && mediaType
          ? { mediaType }
          : {}),
        dataBase64: base64,
        ...(previewUrl !== undefined ? { previewUrl } : {}),
        ...(dataUrl !== undefined ? { dataUrl } : {}),
      });
    }
    return rehydrated;
  }

  private async unlinkIfStillInvalidLocked(
    filePath: string,
    hostId: string,
    draftKey: string,
  ): Promise<void> {
    const read = await this.safeReadUtf8File(filePath);
    if (read.status === "missing" || read.status === "unsafe") return;
    if (read.status === "ok") {
      try {
        const parsed: unknown = JSON.parse(read.text);
        if (sanitizePersistedDraftEntry(parsed, hostId, draftKey)) {
          return;
        }
      } catch {
        // Fall through and remove corrupt regular file.
      }
    }
    if (await this.safeUnlinkRegularFile(filePath)) {
      const index = await this.ensureDiskIndexLocked();
      index.drafts.delete(filePath);
      await this.gcOrphanBlobsLocked(index);
    }
  }

  async read(
    hostId: string,
    draftKey: string,
  ): Promise<ComposerDraftEntry | null> {
    if (!nonEmptyString(hostId) || !nonEmptyString(draftKey)) return null;

    // Serialize reads behind queued mutations so a concurrent write/delete/GC
    // can never observe stale data or unlink a referenced blob mid-rehydration.
    return this.enqueue(async () => {
      if ((await this.checkDirSafety(this.dir)) !== "ok") return null;

      const filePath = this.filePathFor(hostId, draftKey);
      const read = await this.safeReadUtf8File(filePath);
      if (read.status !== "ok") {
        return null;
      }

      let persisted: PersistedComposerDraftEntry | null = null;
      try {
        const parsed: unknown = JSON.parse(read.text);
        persisted = sanitizePersistedDraftEntry(parsed, hostId, draftKey);
      } catch {
        persisted = null;
      }

      if (!persisted) {
        await this.unlinkIfStillInvalidLocked(filePath, hostId, draftKey);
        return null;
      }

      const attachments = await this.rehydrateAttachments(persisted.attachments);
      if (!attachments) {
        return null;
      }

      const inlineNodes = await this.rehydrateInlineNodes(persisted.inlineNodes);
      if (inlineNodes === null) {
        return null;
      }

      return {
        schemaVersion: COMPOSER_DRAFT_SCHEMA_VERSION,
        hostId: persisted.hostId,
        draftKey: persisted.draftKey,
        updatedAt: persisted.updatedAt,
        text: persisted.text,
        attachments,
        comments: persisted.comments,
        ...(inlineNodes !== undefined ? { inlineNodes } : {}),
      };
    });
  }

  async write(
    hostId: string,
    draftKey: string,
    rawPayload: ComposerDraftPayload,
  ): Promise<boolean> {
    const req = sanitizeComposerDraftWriteRequest({
      hostId,
      draftKey,
      text: rawPayload?.text,
      attachments: rawPayload?.attachments,
      comments: rawPayload?.comments,
      ...(rawPayload?.inlineNodes !== undefined
        ? { inlineNodes: rawPayload.inlineNodes }
        : {}),
      updatedAt: rawPayload?.updatedAt,
    });
    if (!req) return false;

    return this.enqueue(async () => {
      const dirStatus = await this.checkDirSafety(this.dir);
      if (dirStatus === "unsafe") return false;

      const hash = composerDraftKeyHash(req.hostId, req.draftKey);
      const fileName = `${hash}.json`;
      const targetPath = join(this.dir, fileName);

      // Empty draft auto-delete + orphan blob GC.
      if (isEmptyDraft(req.text, req.attachments, req.comments, req.inlineNodes)) {
        if (dirStatus === "ok") {
          const index = await this.ensureDiskIndexLocked();
          await this.safeUnlinkRegularFile(targetPath);
          index.drafts.delete(targetPath);
          await this.gcOrphanBlobsLocked(index);
        }
        return true;
      }

      const { persistedAttachments, persistedInlineNodes, blobs } =
        this.externalizeDraftPayloads(req.attachments, req.inlineNodes);
      const updatedAt =
        req.updatedAt !== undefined && req.updatedAt > 0
          ? req.updatedAt
          : this.now();

      const entry: PersistedComposerDraftEntry = {
        schemaVersion: COMPOSER_DRAFT_SCHEMA_VERSION,
        hostId: req.hostId,
        draftKey: req.draftKey,
        updatedAt,
        text: req.text,
        attachments: persistedAttachments,
        comments: req.comments,
        ...(persistedInlineNodes !== undefined
          ? { inlineNodes: persistedInlineNodes }
          : {}),
      };

      let serialized: string;
      try {
        serialized = JSON.stringify(entry);
      } catch {
        return false;
      }

      const jsonBytes = Buffer.byteLength(serialized, "utf8");
      let entryBlobBytes = 0;
      for (const buf of blobs.values()) {
        entryBlobBytes += buf.length;
      }

      // Fail-closed: if a single draft + its blobs exceed total byte budget,
      // refuse to persist and clean up any stale entry for that key.
      if (jsonBytes + entryBlobBytes > this.maxTotalBytes) {
        if (dirStatus === "ok") {
          const index = await this.ensureDiskIndexLocked();
          await this.safeUnlinkRegularFile(targetPath);
          index.drafts.delete(targetPath);
          await this.gcOrphanBlobsLocked(index);
        }
        return false;
      }

      if (!(await this.ensureSafeDir(this.dir))) return false;

      const index = await this.ensureDiskIndexLocked();

      // Refuse to overwrite a symlink at targetPath before writing any blobs.
      try {
        const existing = await fsp.lstat(targetPath);
        if (existing.isSymbolicLink() || !existing.isFile()) {
          return false;
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code !== "ENOENT") return false;
      }

      // Persist externalized blobs first so the draft JSON never points to missing blobs.
      if (blobs.size > 0) {
        for (const [blobId, buf] of blobs.entries()) {
          const ok = await this.ensureBlobPersistedLocked(blobId, buf);
          if (!ok) {
            await this.gcOrphanBlobsLocked(index);
            return false;
          }
          index.blobs.set(blobId, buf.length);
        }
      }

      const tmpPath = join(
        this.dir,
        `${hash}.json.tmp.${process.pid}.${randomBytes(6).toString("hex")}`,
      );
      const written = await this.atomicWriteFile(
        targetPath,
        tmpPath,
        serialized,
      );
      if (!written) {
        await this.gcOrphanBlobsLocked(index);
        return false;
      }

      const blobIds = collectBlobIdsFromDraft(
        persistedAttachments,
        persistedInlineNodes,
      );
      index.drafts.set(targetPath, {
        fileName,
        filePath: targetPath,
        hostId: entry.hostId,
        draftKey: entry.draftKey,
        updatedAt: entry.updatedAt,
        jsonBytes,
        blobIds,
      });

      await this.enforceLimitsLocked(index, targetPath);
      return true;
    });
  }

  async delete(hostId: string, draftKey: string): Promise<boolean> {
    if (!nonEmptyString(hostId) || !nonEmptyString(draftKey)) return false;
    return this.enqueue(async () => {
      if ((await this.checkDirSafety(this.dir)) !== "ok") return false;
      const index = await this.ensureDiskIndexLocked();
      const targetPath = this.filePathFor(hostId, draftKey);
      const removed = await this.safeUnlinkRegularFile(targetPath);
      index.drafts.delete(targetPath);
      await this.gcOrphanBlobsLocked(index);
      return removed;
    });
  }

  async clearHost(hostId: string): Promise<number> {
    if (!nonEmptyString(hostId)) return 0;
    return this.enqueue(async () => {
      if ((await this.checkDirSafety(this.dir)) !== "ok") return 0;
      const index = await this.ensureDiskIndexLocked();
      let cleared = 0;
      for (const [filePath, item] of [...index.drafts.entries()]) {
        if (item.hostId === hostId) {
          if (await this.safeUnlinkRegularFile(filePath)) {
            cleared += 1;
          }
          index.drafts.delete(filePath);
        }
      }
      if (cleared > 0) {
        await this.gcOrphanBlobsLocked(index);
      }
      return cleared;
    });
  }

  async listKeys(hostId?: string): Promise<ComposerDraftKeyInfo[]> {
    const filterHost =
      hostId !== undefined ? nonEmptyString(hostId) : undefined;
    if (hostId !== undefined && !filterHost) return [];
    return this.enqueue(async () => {
      if ((await this.checkDirSafety(this.dir)) !== "ok") return [];
      const index = await this.ensureDiskIndexLocked();
      const out: ComposerDraftKeyInfo[] = [];
      for (const item of index.drafts.values()) {
        if (filterHost !== undefined && item.hostId !== filterHost) continue;
        out.push({
          hostId: item.hostId,
          draftKey: item.draftKey,
          updatedAt: item.updatedAt,
        });
      }
      out.sort((a, b) => {
        if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
        const h = a.hostId.localeCompare(b.hostId);
        return h !== 0 ? h : a.draftKey.localeCompare(b.draftKey);
      });
      return out;
    });
  }

  private async ensureDiskIndexLocked(): Promise<DiskDraftIndex> {
    if (this.diskIndex !== null) return this.diskIndex;
    const scanned = await this.scanDiskLocked();
    this.diskIndex = scanned;
    return scanned;
  }

  private async scanDiskLocked(): Promise<DiskDraftIndex> {
    const drafts = new Map<string, DiskDraftIndexItem>();
    const blobs = new Map<string, number>();

    if ((await this.checkDirSafety(this.dir)) === "ok") {
      let names: string[];
      try {
        names = await fsp.readdir(this.dir);
      } catch {
        names = [];
      }

      for (const fileName of names) {
        const filePath = join(this.dir, fileName);
        if (fileName.includes(".json.tmp.")) {
          await this.safeUnlinkRegularFile(filePath);
          continue;
        }
        if (!fileName.endsWith(".json")) continue;

        let statSize = 0;
        let text = "";
        try {
          const st = await fsp.lstat(filePath);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          statSize = st.size;
          text = await fsp.readFile(filePath, "utf8");
        } catch {
          continue;
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          await this.safeUnlinkRegularFile(filePath);
          continue;
        }

        const entry = sanitizePersistedDraftEntry(parsed);
        if (!entry) {
          await this.safeUnlinkRegularFile(filePath);
          continue;
        }

        const expectedFileName = `${composerDraftKeyHash(entry.hostId, entry.draftKey)}.json`;
        if (fileName !== expectedFileName) {
          await this.safeUnlinkRegularFile(filePath);
          continue;
        }

        drafts.set(filePath, {
          fileName,
          filePath,
          hostId: entry.hostId,
          draftKey: entry.draftKey,
          updatedAt: entry.updatedAt,
          jsonBytes: statSize,
          blobIds: collectBlobIdsFromDraft(entry.attachments, entry.inlineNodes),
        });
      }
    }

    if ((await this.checkDirSafety(this.blobsDir)) === "ok") {
      let blobNames: string[];
      try {
        blobNames = await fsp.readdir(this.blobsDir);
      } catch {
        blobNames = [];
      }

      for (const blobName of blobNames) {
        const blobPath = join(this.blobsDir, blobName);
        if (blobName.includes(".tmp.")) {
          await this.safeUnlinkRegularFile(blobPath);
          continue;
        }
        try {
          const st = await fsp.lstat(blobPath);
          if (st.isSymbolicLink() || !st.isFile()) continue;
          blobs.set(blobName, st.size);
        } catch {
          continue;
        }
      }
    }

    return { drafts, blobs };
  }

  private async gcOrphanBlobsLocked(index: DiskDraftIndex): Promise<number> {
    if ((await this.checkDirSafety(this.blobsDir)) !== "ok") return 0;

    const referenced = new Set<string>();
    for (const draft of index.drafts.values()) {
      for (const blobId of draft.blobIds) {
        referenced.add(blobId);
      }
    }

    let names: string[];
    try {
      names = await fsp.readdir(this.blobsDir);
    } catch {
      return 0;
    }

    let removed = 0;
    for (const fileName of names) {
      if (referenced.has(fileName)) continue;
      const blobPath = join(this.blobsDir, fileName);
      if (await this.safeUnlinkRegularFile(blobPath)) {
        removed += 1;
        index.blobs.delete(fileName);
      }
    }

    for (const blobId of [...index.blobs.keys()]) {
      if (!referenced.has(blobId)) {
        index.blobs.delete(blobId);
      }
    }

    return removed;
  }

  private async enforceLimitsLocked(
    index: DiskDraftIndex,
    protectedFilePath?: string,
  ): Promise<void> {
    const compareOldestFirst = (
      a: DiskDraftIndexItem,
      b: DiskDraftIndexItem,
    ): number => {
      if (a.updatedAt !== b.updatedAt) return a.updatedAt - b.updatedAt;
      return a.fileName.localeCompare(b.fileName);
    };

    // Build live reference counts for blobs across indexed drafts.
    const refCounts = new Map<string, number>();
    let totalDraftBytes = 0;
    for (const item of index.drafts.values()) {
      totalDraftBytes += item.jsonBytes;
      for (const blobId of item.blobIds) {
        refCounts.set(blobId, (refCounts.get(blobId) ?? 0) + 1);
      }
    }

    let totalBlobBytes = 0;
    for (const blobId of refCounts.keys()) {
      totalBlobBytes += index.blobs.get(blobId) ?? 0;
    }

    const evictDraft = async (victim: DiskDraftIndexItem): Promise<void> => {
      await this.safeUnlinkRegularFile(victim.filePath);
      index.drafts.delete(victim.filePath);
      totalDraftBytes -= victim.jsonBytes;
      for (const blobId of victim.blobIds) {
        const nextCount = (refCounts.get(blobId) ?? 0) - 1;
        if (nextCount <= 0) {
          refCounts.delete(blobId);
          totalBlobBytes -= index.blobs.get(blobId) ?? 0;
          await this.safeUnlinkRegularFile(join(this.blobsDir, blobId));
          index.blobs.delete(blobId);
        } else {
          refCounts.set(blobId, nextCount);
        }
      }
    };

    const sortedCandidates = (): DiskDraftIndexItem[] => {
      const list = [...index.drafts.values()].sort(compareOldestFirst);
      if (protectedFilePath && list.length > 1) {
        // Keep the just-written draft last for eviction so clock skew cannot evict it.
        const others = list.filter((i) => i.filePath !== protectedFilePath);
        const self = list.find((i) => i.filePath === protectedFilePath);
        return self ? [...others, self] : others;
      }
      return list;
    };

    // 1. Enforce max draft count (oldest updatedAt first).
    if (index.drafts.size > this.maxDrafts) {
      const candidates = sortedCandidates();
      const excess = index.drafts.size - this.maxDrafts;
      for (let i = 0; i < excess && i < candidates.length; i += 1) {
        await evictDraft(candidates[i]!);
      }
    }

    // 2. Enforce total disk byte budget (draft JSON + deduplicated blobs).
    if (totalDraftBytes + totalBlobBytes > this.maxTotalBytes) {
      const candidates = sortedCandidates();
      for (const victim of candidates) {
        if (totalDraftBytes + totalBlobBytes <= this.maxTotalBytes) break;
        await evictDraft(victim);
      }
    }

    // 3. Final sweep for any orphaned blobs left behind by edits or previous crashes.
    await this.gcOrphanBlobsLocked(index);
  }
}
