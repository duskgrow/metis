import {
  isImageFilePath,
  isSvgFilePath,
  resolveFileRefForWorkspace,
} from "./path-utils";
import { buildSafeImageDataUrlFromMedia } from "./svg-sanitize";
import type { RendererBridge } from "./types";

const DEFAULT_MAX_MARKDOWN_IMAGE_CACHE_ENTRIES = 32;

export interface CreateMarkdownImageResolverParams {
  readonly bridge: Pick<
    RendererBridge,
    "readWorkspaceFileDetail" | "readWorkspaceFile" | "readHostFile"
  >;
  readonly nodeId?: string | null;
  readonly workspaceCwd?: string | null;
  readonly baseDir?: string | null;
  readonly sessionId?: string | null;
  readonly maxEntries?: number;
}

function stripImageUrlQueryAndHash(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const idx = trimmed.search(/[?#]/);
  return idx >= 0 ? trimmed.slice(0, idx) : trimmed;
}

function safeDecodeImageSrcPercent(raw: string): string {
  if (!raw.includes("%") || /^file:/i.test(raw)) return raw;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw.replace(/%[0-9A-Fa-f]{2}/g, (seq) => {
      try {
        return decodeURIComponent(seq);
      } catch {
        return seq;
      }
    });
  }
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function setBoundedLru(
  cache: Map<string, string>,
  key: string,
  value: string,
  maxEntries: number,
): void {
  if (cache.has(key)) {
    cache.delete(key);
  }
  cache.set(key, value);
  while (cache.size > maxEntries) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function toSafeDataUrlFromMediaPayload(
  targetPath: string,
  payload: {
    readonly binary: boolean;
    readonly text: string | null;
    readonly mimeType?: string;
    readonly imageBase64?: string;
    readonly oversized?: boolean;
  } | null,
): string | null {
  if (!payload || payload.oversized) return null;

  const mime = payload.mimeType?.trim().toLowerCase() ?? "";
  if (mime === "image/svg+xml") {
    if (payload.binary || typeof payload.text !== "string") return null;
    return buildSafeImageDataUrlFromMedia("image/svg+xml", payload.text);
  }

  if (mime && payload.imageBase64) {
    return buildSafeImageDataUrlFromMedia(mime, payload.imageBase64);
  }

  // Fallback for `.svg` returned without explicit `mimeType` (e.g. text-only bridge/mock)
  if (
    !mime &&
    isSvgFilePath(targetPath) &&
    !payload.binary &&
    typeof payload.text === "string"
  ) {
    return buildSafeImageDataUrlFromMedia("image/svg+xml", payload.text);
  }

  return null;
}

/**
 * Create a bounded-LRU, in-flight-deduplicated local Markdown image resolver
 * for `<MarkdownBody resolveImageSrc={...} />`.
 *
 * - Resolves relative & absolute paths via `resolveFileRefForWorkspace(..., { baseDir })`
 * - Reads workspace images via `readWorkspaceFileDetail(..., { includeMedia: true })`
 *   and external/host images via `readHostFile(..., { includeMedia: true })`
 * - Sanitizes SVGs and validates raster base64 via `buildSafeImageDataUrlFromMedia`
 * - Returns `null` for oversized, missing, disallowed, or non-image targets
 */
export function createMarkdownImageResolver(
  params: CreateMarkdownImageResolverParams,
): (rawSrc: string) => Promise<string | null> {
  const { bridge } = params;
  const nodeId = params.nodeId?.trim() ?? "";
  const workspaceCwd = params.workspaceCwd?.trim() || undefined;
  const baseDir = params.baseDir?.trim() || undefined;
  const sessionId = params.sessionId?.trim() || undefined;
  const maxEntries = Math.max(
    1,
    Math.floor(params.maxEntries ?? DEFAULT_MAX_MARKDOWN_IMAGE_CACHE_ENTRIES),
  );

  const lruCache = new Map<string, string>();
  const inFlight = new Map<string, Promise<string | null>>();

  return async (rawSrc: string): Promise<string | null> => {
    if (!nodeId || typeof rawSrc !== "string") return null;
    const stripped = stripImageUrlQueryAndHash(rawSrc);
    if (!stripped || hasControlChars(stripped)) return null;
    const decoded = safeDecodeImageSrcPercent(stripped);
    if (!decoded || hasControlChars(decoded)) return null;

    const resolved = resolveFileRefForWorkspace(
      decoded,
      workspaceCwd,
      baseDir ? { baseDir } : undefined,
    );

    const resolvedKey =
      resolved.kind === "workspace"
        ? `ws:${resolved.relativePath}`
        : `ext:${resolved.localPath}`;
    const targetPath =
      resolved.kind === "workspace"
        ? resolved.relativePath
        : resolved.localPath;

    if (!targetPath || !isImageFilePath(targetPath)) {
      return null;
    }
    if (resolved.kind === "workspace" && !workspaceCwd && !sessionId) {
      return null;
    }

    const cacheKey = `${nodeId}|${workspaceCwd ?? ""}|${resolvedKey}`;
    const cached = lruCache.get(cacheKey);
    if (cached !== undefined) {
      setBoundedLru(lruCache, cacheKey, cached, maxEntries);
      return cached;
    }

    const existingFlight = inFlight.get(cacheKey);
    if (existingFlight) {
      return existingFlight;
    }

    const promise = (async (): Promise<string | null> => {
      try {
        if (resolved.kind === "workspace") {
          if (typeof bridge.readWorkspaceFileDetail === "function") {
            const detail = await bridge.readWorkspaceFileDetail(
              nodeId,
              resolved.relativePath,
              sessionId,
              {
                hostId: nodeId,
                ...(workspaceCwd ? { cwd: workspaceCwd } : {}),
                includeMedia: true,
              },
            );
            const dataUrl = toSafeDataUrlFromMediaPayload(
              resolved.relativePath,
              detail,
            );
            if (dataUrl) {
              setBoundedLru(lruCache, cacheKey, dataUrl, maxEntries);
            }
            return dataUrl;
          }
          if (
            isSvgFilePath(resolved.relativePath) &&
            typeof bridge.readWorkspaceFile === "function"
          ) {
            const text = await bridge.readWorkspaceFile(
              nodeId,
              resolved.relativePath,
              sessionId,
              {
                hostId: nodeId,
                ...(workspaceCwd ? { cwd: workspaceCwd } : {}),
              },
            );
            if (typeof text !== "string") return null;
            const dataUrl = buildSafeImageDataUrlFromMedia(
              "image/svg+xml",
              text,
            );
            if (dataUrl) {
              setBoundedLru(lruCache, cacheKey, dataUrl, maxEntries);
            }
            return dataUrl;
          }
          return null;
        }

        if (typeof bridge.readHostFile !== "function") {
          return null;
        }
        const res = await bridge.readHostFile(nodeId, resolved.localPath, {
          ...(workspaceCwd ? { cwd: workspaceCwd } : {}),
          includeMedia: true,
        });
        if (!res?.ok || !res.file) return null;
        const dataUrl = toSafeDataUrlFromMediaPayload(
          resolved.localPath,
          res.file,
        );
        if (dataUrl) {
          setBoundedLru(lruCache, cacheKey, dataUrl, maxEntries);
        }
        return dataUrl;
      } catch {
        return null;
      }
    })();

    inFlight.set(cacheKey, promise);
    try {
      return await promise;
    } finally {
      if (inFlight.get(cacheKey) === promise) {
        inFlight.delete(cacheKey);
      }
    }
  };
}
