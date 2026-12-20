import type {
  ComposerAttachment,
  MessageMediaAttachment,
  SessionImageLimits,
} from "./types-session";

export const SUPPORTED_IMAGE_MEDIA_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;

export const DEFAULT_SESSION_IMAGE_LIMITS = {
  maxImageBytes: 10 * 1024 * 1024,
  maxImagesPerMessage: 8,
  maxMessageImageBytes: 14 * 1024 * 1024,
} as const;

/** Keep raw file uploads comfortably inside the 20 MiB JSON-RPC body budget (base64 expands ~33%). */
export const MAX_UPLOADED_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_UPLOADED_FILES_PER_MESSAGE = 8;
export const MAX_MESSAGE_UPLOADED_FILE_BYTES = 14 * 1024 * 1024;

const SAFE_RASTER_IMAGE_MIME_SET = new Set<string>(SUPPORTED_IMAGE_MEDIA_TYPES);
const SAFE_RASTER_DATA_URL_RE =
  /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i;
const SAFE_BASE64_RE = /^[A-Za-z0-9+/=\s]+$/;

export function buildSafeImageDataUrl(
  rawData: unknown,
  mediaType?: unknown,
): string | undefined {
  if (typeof rawData !== "string") return undefined;
  const trimmed = rawData.trim();
  if (!trimmed) return undefined;
  if (trimmed.toLowerCase().startsWith("data:")) {
    const match = SAFE_RASTER_DATA_URL_RE.exec(trimmed);
    if (!match) return undefined;
    const mime = match[1]!.toLowerCase();
    const cleanBase64 = match[2]!.replace(/\s+/g, "");
    if (!cleanBase64) return undefined;
    return `data:${mime};base64,${cleanBase64}`;
  }
  const rawMime =
    typeof mediaType === "string"
      ? (mediaType.split(";")[0]?.trim().toLowerCase() ?? "")
      : "";
  const normalizedMime = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
  if (!SAFE_RASTER_IMAGE_MIME_SET.has(normalizedMime)) return undefined;
  if (!SAFE_BASE64_RE.test(trimmed)) return undefined;
  const cleanBase64 = trimmed.replace(/\s+/g, "");
  if (!cleanBase64) return undefined;
  return `data:${normalizedMime};base64,${cleanBase64}`;
}

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  json: "application/json",
  xml: "application/xml",
  yaml: "application/yaml",
  yml: "application/yaml",
  toml: "application/toml",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  html: "text/html",
  htm: "text/html",
  css: "text/css",
  js: "application/javascript",
  mjs: "application/javascript",
  cjs: "application/javascript",
  ts: "application/typescript",
  tsx: "application/typescript",
  jsx: "application/javascript",
  py: "text/x-python",
  rs: "text/x-rust",
  go: "text/x-go",
  java: "text/x-java",
  sh: "text/x-shellscript",
  log: "text/plain",
  pdf: "application/pdf",
};

const ACP_TEXT_EXTENSIONS = new Set([
  "txt",
  "md",
  "markdown",
  "json",
  "jsonl",
  "yaml",
  "yml",
  "toml",
  "xml",
  "svg",
  "csv",
  "tsv",
  "log",
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "py",
  "rs",
  "go",
  "java",
  "kt",
  "c",
  "h",
  "cc",
  "cpp",
  "hpp",
  "cs",
  "rb",
  "php",
  "swift",
  "sh",
  "bash",
  "zsh",
  "ps1",
  "css",
  "scss",
  "less",
  "html",
  "htm",
  "sql",
  "env",
  "ini",
  "conf",
  "cfg",
  "properties",
  "dockerfile",
  "gitignore",
  "diff",
  "patch",
]);

const ACP_TEXT_MIME_TYPES = new Set([
  "application/json",
  "application/ld+json",
  "application/xml",
  "application/javascript",
  "application/x-javascript",
  "application/typescript",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/x-sh",
  "application/sql",
  "image/svg+xml",
]);

export function formatByteSize(bytes?: number): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function isMultimodalAttachment(
  att: Pick<ComposerAttachment, "kind">,
): boolean {
  return att.kind === "image" || att.kind === "uploaded_file";
}

export function splitComposerAttachments(
  attachments?: readonly ComposerAttachment[],
): {
  readonly contextAttachments: ComposerAttachment[];
  readonly mediaAttachments: ComposerAttachment[];
} {
  if (!attachments || attachments.length === 0) {
    return { contextAttachments: [], mediaAttachments: [] };
  }
  const contextAttachments: ComposerAttachment[] = [];
  const mediaAttachments: ComposerAttachment[] = [];
  for (const att of attachments) {
    if (isMultimodalAttachment(att)) mediaAttachments.push(att);
    else contextAttachments.push(att);
  }
  return { contextAttachments, mediaAttachments };
}

export function toMessageMediaAttachments(
  attachments?: readonly ComposerAttachment[],
): MessageMediaAttachment[] {
  if (!attachments || attachments.length === 0) return [];
  const out: MessageMediaAttachment[] = [];
  for (const att of attachments) {
    if (att.kind === "image") {
      const mediaType = att.mediaType || "image/png";
      const dataUrl =
        buildSafeImageDataUrl(att.previewUrl, mediaType) ??
        buildSafeImageDataUrl(att.dataBase64, mediaType);
      const name = att.fileName ?? att.label;
      out.push({
        id: att.id,
        kind: "image",
        mediaType,
        ...(name ? { name } : {}),
        ...(att.bytes !== undefined ? { bytes: att.bytes } : {}),
        ...(att.width !== undefined ? { width: att.width } : {}),
        ...(att.height !== undefined ? { height: att.height } : {}),
        ...(dataUrl ? { dataUrl } : {}),
      });
    } else if (att.kind === "uploaded_file") {
      const name = att.fileName ?? att.label;
      out.push({
        id: att.id,
        kind: "file",
        ...(att.mediaType ? { mediaType: att.mediaType } : {}),
        ...(name ? { name } : {}),
        ...(att.bytes !== undefined ? { bytes: att.bytes } : {}),
      });
    }
  }
  return out;
}

export function inferMimeTypeFromFileName(name?: string): string | undefined {
  if (!name) return undefined;
  const dot = name.lastIndexOf(".");
  if (dot < 0 || dot === name.length - 1) return undefined;
  const ext = name.slice(dot + 1).toLowerCase();
  return EXT_TO_MIME[ext];
}

export function normalizeMediaType(
  rawType?: string,
  fileName?: string,
): string {
  const cleaned = rawType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (cleaned === "image/jpg") return "image/jpeg";
  if (cleaned) return cleaned;
  return inferMimeTypeFromFileName(fileName) ?? "application/octet-stream";
}

export function isImageMediaType(mediaType: string): boolean {
  return mediaType.startsWith("image/") && mediaType !== "image/svg+xml";
}

export function isAcpTextCompatibleFile(
  mediaType?: string,
  fileName?: string,
): boolean {
  const norm = mediaType?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (norm.startsWith("text/")) return true;
  if (ACP_TEXT_MIME_TYPES.has(norm)) return true;
  if (fileName) {
    const base = fileName.split(/[\\/]/).pop()?.toLowerCase() ?? "";
    if (base === "dockerfile" || base === "makefile" || base === ".gitignore") {
      return true;
    }
    const dot = base.lastIndexOf(".");
    if (dot >= 0 && dot < base.length - 1) {
      const ext = base.slice(dot + 1);
      if (ACP_TEXT_EXTENSIONS.has(ext)) return true;
    }
  }
  return false;
}

export function decodeBase64ToUtf8(base64: string): string | null {
  try {
    let bytes: Uint8Array;
    if (typeof Buffer !== "undefined") {
      bytes = Buffer.from(base64, "base64");
    } else if (typeof atob === "function") {
      const binary = atob(base64);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
    } else {
      return null;
    }
    for (let i = 0; i < bytes.length; i += 1) {
      if (bytes[i] === 0) return null;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64");
  }
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

export async function readBlobAsBase64(blob: Blob): Promise<string> {
  if (typeof FileReader !== "undefined") {
    return await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const res = typeof reader.result === "string" ? reader.result : "";
        const comma = res.indexOf(",");
        resolve(comma >= 0 ? res.slice(comma + 1) : res);
      };
      reader.onerror = () =>
        reject(reader.error ?? new Error("读取文件失败"));
      reader.readAsDataURL(blob);
    });
  }
  const buf = await blob.arrayBuffer();
  return bytesToBase64(new Uint8Array(buf));
}

export async function measureImageDimensions(
  dataUrl: string,
): Promise<{ width: number; height: number } | undefined> {
  if (typeof Image === "undefined") return undefined;
  return await new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;
      resolve(width > 0 && height > 0 ? { width, height } : undefined);
    };
    img.onerror = () => resolve(undefined);
    img.src = dataUrl;
  });
}

async function convertImageDataUrlToPng(
  dataUrl: string,
): Promise<{
  readonly base64: string;
  readonly dataUrl: string;
  readonly bytes: number;
  readonly width?: number;
  readonly height?: number;
} | null> {
  if (typeof Image === "undefined" || typeof document === "undefined") {
    return null;
  }
  return await new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const width = img.naturalWidth || img.width;
        const height = img.naturalHeight || img.height;
        if (!width || !height) {
          resolve(null);
          return;
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          resolve(null);
          return;
        }
        ctx.drawImage(img, 0, 0);
        const pngDataUrl = canvas.toDataURL("image/png");
        const comma = pngDataUrl.indexOf(",");
        if (comma < 0) {
          resolve(null);
          return;
        }
        const base64 = pngDataUrl.slice(comma + 1);
        const bytes = Math.floor((base64.replace(/=+$/, "").length * 3) / 4);
        resolve({ base64, dataUrl: pngDataUrl, bytes, width, height });
      } catch {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

export interface ClipboardFileItemLike {
  readonly kind?: string;
  getAsFile(): File | null;
}

export interface ClipboardDataLike {
  readonly items?: ArrayLike<ClipboardFileItemLike | null | undefined> | null;
  readonly files?: ArrayLike<File | null | undefined> | null;
}

/**
 * Extract pasted files from a clipboard event using a single primary source
 * (`items`) with fallback to `files` only when `items` yields no files.
 * Deduplicates by `(name, size, type)` without `lastModified`, because Chromium
 * frequently instantiates duplicate `File` wrappers with distinct timestamps
 * for the same clipboard screenshot.
 */
export function extractClipboardFiles(
  clipboardData: ClipboardDataLike | null | undefined,
): File[] {
  if (!clipboardData) return [];
  const extracted: File[] = [];
  const seen = new Set<string>();
  const pushFile = (file: File | null | undefined) => {
    if (!file) return;
    const key = `${file.name}:${file.size}:${file.type}`;
    if (seen.has(key)) return;
    seen.add(key);
    extracted.push(file);
  };

  if (clipboardData.items) {
    for (let i = 0; i < clipboardData.items.length; i += 1) {
      const item = clipboardData.items[i];
      if (item && item.kind === "file") {
        pushFile(item.getAsFile());
      }
    }
  }

  if (extracted.length === 0 && clipboardData.files) {
    for (let i = 0; i < clipboardData.files.length; i += 1) {
      pushFile(clipboardData.files[i]);
    }
  }

  return extracted;
}

export interface PrepareMediaAttachmentsOptions {
  readonly existingAttachments?: readonly ComposerAttachment[];
  readonly imageLimits?: SessionImageLimits;
  readonly allowNonImageFiles?: boolean;
  readonly disallowNonImageReason?: string;
  readonly now?: () => number;
}

export interface PrepareMediaAttachmentsResult {
  readonly added: ComposerAttachment[];
  readonly errors: string[];
}

export async function prepareMediaAttachmentsFromFiles(
  files: readonly File[],
  options: PrepareMediaAttachmentsOptions = {},
): Promise<PrepareMediaAttachmentsResult> {
  const now = options.now ?? (() => Date.now());
  const existing = options.existingAttachments ?? [];
  const limits = options.imageLimits;
  const maxImageBytes =
    limits?.maxImageBytes ?? DEFAULT_SESSION_IMAGE_LIMITS.maxImageBytes;
  const maxImagesPerMessage =
    limits?.maxImagesPerMessage ??
    DEFAULT_SESSION_IMAGE_LIMITS.maxImagesPerMessage;
  const maxMessageImageBytes =
    limits?.maxMessageImageBytes ??
    DEFAULT_SESSION_IMAGE_LIMITS.maxMessageImageBytes;
  const allowedImageTypes = new Set(
    (limits?.mediaTypes && limits.mediaTypes.length > 0
      ? limits.mediaTypes
      : SUPPORTED_IMAGE_MEDIA_TYPES
    ).map((t) => t.toLowerCase()),
  );

  let currentImageCount = existing.filter((a) => a.kind === "image").length;
  let currentImageBytes = existing.reduce(
    (sum, a) => sum + (a.kind === "image" ? (a.bytes ?? 0) : 0),
    0,
  );
  let currentFileCount = existing.filter(
    (a) => a.kind === "uploaded_file",
  ).length;
  let currentFileBytes = existing.reduce(
    (sum, a) => sum + (a.kind === "uploaded_file" ? (a.bytes ?? 0) : 0),
    0,
  );
  const maxRawDecodeBytes = Math.max(maxImageBytes * 4, 40 * 1024 * 1024);

  const added: ComposerAttachment[] = [];
  const errors: string[] = [];

  for (let i = 0; i < files.length; i += 1) {
    const file = files[i];
    if (!file) continue;
    const rawName = file.name?.trim() || "";
    const mediaType = normalizeMediaType(file.type, rawName);

    if (isImageMediaType(mediaType)) {
      const displayName = rawName || `图片-${currentImageCount + 1}.png`;
      if (currentImageCount >= maxImagesPerMessage) {
        errors.push(
          `单条消息最多上传 ${maxImagesPerMessage} 张图片，已跳过 ${displayName}`,
        );
        continue;
      }

      let finalMediaType = mediaType;
      let base64: string;
      let bytes = file.size;
      let previewUrl: string;
      let dims: { width: number; height: number } | undefined;

      if (!allowedImageTypes.has(mediaType)) {
        if (file.size > maxRawDecodeBytes) {
          errors.push(
            `图片 ${displayName} 原始文件超过转码大小上限（${formatByteSize(maxRawDecodeBytes)}）`,
          );
          continue;
        }
        try {
          const rawBase64 = await readBlobAsBase64(file);
          const rawDataUrl = `data:${mediaType};base64,${rawBase64}`;
          const converted = await convertImageDataUrlToPng(rawDataUrl);
          if (!converted || !allowedImageTypes.has("image/png")) {
            errors.push(
              `不支持的图片格式（${mediaType}）：${displayName}，请使用 PNG / JPEG / WebP / GIF`,
            );
            continue;
          }
          finalMediaType = "image/png";
          base64 = converted.base64;
          previewUrl = converted.dataUrl;
          bytes = converted.bytes;
          if (converted.width && converted.height) {
            dims = { width: converted.width, height: converted.height };
          }
        } catch {
          errors.push(`读取图片失败：${displayName}`);
          continue;
        }
      } else {
        if (bytes > maxImageBytes) {
          errors.push(
            `图片 ${displayName} 超过单张上限（${formatByteSize(maxImageBytes)}）`,
          );
          continue;
        }
        try {
          base64 = await readBlobAsBase64(file);
          previewUrl = `data:${finalMediaType};base64,${base64}`;
          dims = await measureImageDimensions(previewUrl);
        } catch {
          errors.push(`读取图片失败：${displayName}`);
          continue;
        }
      }

      if (bytes > maxImageBytes) {
        errors.push(
          `图片 ${displayName} 超过单张上限（${formatByteSize(maxImageBytes)}）`,
        );
        continue;
      }
      if (currentImageBytes + bytes > maxMessageImageBytes) {
        errors.push(
          `图片总大小超过单条消息上限（${formatByteSize(maxMessageImageBytes)}），已跳过 ${displayName}`,
        );
        continue;
      }
      if (dims) {
        if (
          limits?.maxImageDimension !== undefined &&
          (dims.width > limits.maxImageDimension ||
            dims.height > limits.maxImageDimension)
        ) {
          errors.push(
            `图片 ${displayName} 尺寸（${dims.width}×${dims.height}）超过限制（${limits.maxImageDimension}px）`,
          );
          continue;
        }
        if (
          limits?.maxImagePixels !== undefined &&
          dims.width * dims.height > limits.maxImagePixels
        ) {
          errors.push(`图片 ${displayName} 像素总数超过限制`);
          continue;
        }
      }

      const detailParts = [
        displayName,
        dims ? `${dims.width}×${dims.height}` : "",
        formatByteSize(bytes),
      ].filter(Boolean);

      added.push({
        id: `img-${now()}-${i}-${Math.random().toString(36).slice(2, 6)}`,
        kind: "image",
        label: displayName,
        fileName: displayName,
        detail: detailParts.join(" · "),
        mediaType: finalMediaType,
        dataBase64: base64,
        previewUrl,
        bytes,
        ...(dims ? { width: dims.width, height: dims.height } : {}),
      });
      currentImageCount += 1;
      currentImageBytes += bytes;
      continue;
    }

    // Non-image file upload
    const fileName = rawName || `file-${i + 1}`;
    if (options.allowNonImageFiles === false) {
      errors.push(
        options.disallowNonImageReason ??
          "当前会话暂不支持直接上传非图片文件",
      );
      continue;
    }
    if (currentFileCount >= MAX_UPLOADED_FILES_PER_MESSAGE) {
      errors.push(
        `单条消息最多上传 ${MAX_UPLOADED_FILES_PER_MESSAGE} 个文件，已跳过 ${fileName}`,
      );
      continue;
    }
    if (file.size > MAX_UPLOADED_FILE_BYTES) {
      errors.push(
        `文件 ${fileName} 超过上传大小上限（${formatByteSize(MAX_UPLOADED_FILE_BYTES)}）`,
      );
      continue;
    }
    if (currentFileBytes + file.size > MAX_MESSAGE_UPLOADED_FILE_BYTES) {
      errors.push(
        `文件总大小超过单条消息上限（${formatByteSize(MAX_MESSAGE_UPLOADED_FILE_BYTES)}），已跳过 ${fileName}`,
      );
      continue;
    }
    try {
      const base64 = await readBlobAsBase64(file);
      added.push({
        id: `ufile-${now()}-${i}-${Math.random().toString(36).slice(2, 6)}`,
        kind: "uploaded_file",
        label: fileName,
        fileName,
        detail: [fileName, formatByteSize(file.size)].filter(Boolean).join(" · "),
        mediaType,
        dataBase64: base64,
        bytes: file.size,
      });
      currentFileCount += 1;
      currentFileBytes += file.size;
    } catch {
      errors.push(`读取文件失败：${fileName}`);
    }
  }

  return { added, errors };
}
