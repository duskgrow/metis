import type {
  MetisSessionArtifact,
  MetisSessionArtifactContent,
} from "@metis/protocol/runtime";
import type { ComposerAttachment } from "../bridge/types";

export const OPEN_ARTIFACT_EVENT = "metis:open-artifact";

export interface OpenArtifactEventDetail {
  readonly sessionId?: string;
  readonly artifactId?: string;
  readonly relativePath?: string;
  readonly query?: string;
}

export interface FocusedArtifactTarget {
  readonly artifactId?: string;
  readonly relativePath?: string;
  readonly nonce: number;
}

export const SAFE_ARTIFACT_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
  "image/svg+xml",
]);

export const SAFE_INLINE_RASTER_IMAGE_MIMES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/avif",
]);

export function isSafeInlineRasterImageMime(
  mimeType: string | null | undefined,
): boolean {
  if (typeof mimeType !== "string") return false;
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return SAFE_INLINE_RASTER_IMAGE_MIMES.has(normalized);
}

const BASE64_PAYLOAD_RE =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const MAX_CITED_ARTIFACT_CHARS = 16_000;

export function dispatchOpenArtifact(detail: OpenArtifactEventDetail): void {
  if (typeof window === "undefined" || typeof CustomEvent !== "function") {
    return;
  }
  try {
    window.dispatchEvent(
      new CustomEvent<OpenArtifactEventDetail>(OPEN_ARTIFACT_EVENT, {
        detail,
      }),
    );
  } catch {
    // Ignore in non-DOM test environments.
  }
}

export function getArtifactDisplayTitle(
  artifact: Pick<MetisSessionArtifact, "title" | "name">,
): string {
  const title = artifact.title?.trim();
  return title || artifact.name;
}

export function sortArtifactsByRecency(
  artifacts: readonly MetisSessionArtifact[],
): MetisSessionArtifact[] {
  return [...artifacts].sort((a, b) => {
    const diff = (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0);
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name);
  });
}

export function formatArtifactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatArtifactKindLabel(
  kind: MetisSessionArtifact["kind"],
): string {
  if (kind === "markdown") return "Markdown";
  if (kind === "image") return "图片";
  return "文本";
}

export function buildSafeImageDataUrl(
  mimeType: string,
  base64Content: string,
): string | null {
  if (typeof mimeType !== "string" || typeof base64Content !== "string") {
    return null;
  }
  const rawMime = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  const normalizedMime = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
  if (!SAFE_ARTIFACT_IMAGE_MIME_TYPES.has(normalizedMime)) {
    return null;
  }
  const cleanBase64 = base64Content.replace(/\s+/g, "");
  if (!cleanBase64 || !BASE64_PAYLOAD_RE.test(cleanBase64)) {
    return null;
  }
  return `data:${normalizedMime};base64,${cleanBase64}`;
}

/**
 * Resolve an artifact by user query (`/artifact <name>`):
 * 1. Empty query -> latest artifact by `updatedAtMs`
 * 2. Case-insensitive exact match on `id`, `name`, `title`, or `relativePath`
 * 3. Case-insensitive prefix match on `name`, `title`, `relativePath`, or `id`
 * 4. Case-insensitive substring match on `name`, `title`, `relativePath`, or `summary`
 */
export function findArtifactByQuery(
  artifacts: readonly MetisSessionArtifact[],
  query: string,
): MetisSessionArtifact | null {
  if (artifacts.length === 0) return null;
  const trimmed = query.trim();
  if (!trimmed) {
    return sortArtifactsByRecency(artifacts)[0] ?? null;
  }
  const q = trimmed.toLowerCase();
  const ordered = sortArtifactsByRecency(artifacts);

  const exact = ordered.find((a) => {
    const fields = [a.id, a.name, a.title ?? "", a.relativePath];
    return fields.some((f) => f.trim().toLowerCase() === q);
  });
  if (exact) return exact;

  const prefix = ordered.find((a) => {
    const fields = [a.name, a.title ?? "", a.relativePath, a.id];
    return fields.some((f) => f.trim().toLowerCase().startsWith(q));
  });
  if (prefix) return prefix;

  const sub = ordered.find((a) => {
    const fields = [a.name, a.title ?? "", a.relativePath, a.summary ?? ""];
    return fields.some((f) => f.trim().toLowerCase().includes(q));
  });
  return sub ?? null;
}

export function buildArtifactComposerAttachment(
  artifact: MetisSessionArtifact,
  content?: MetisSessionArtifactContent | null,
): ComposerAttachment {
  const displayTitle = getArtifactDisplayTitle(artifact);
  const safePath = artifact.relativePath || artifact.name;
  if (
    content &&
    content.encoding === "utf8" &&
    content.content.trim().length > 0 &&
    artifact.kind !== "image"
  ) {
    const truncated = content.content.length > MAX_CITED_ARTIFACT_CHARS;
    const body = truncated
      ? content.content.slice(0, MAX_CITED_ARTIFACT_CHARS)
      : content.content;
    return {
      id: `artifact-cite-${artifact.id}-${Date.now()}`,
      kind: "file_snippet",
      label: displayTitle,
      detail: `产物 · ${safePath}`,
      filePath: safePath,
      content: body,
      ...(truncated ? { truncated: true } : {}),
    };
  }
  return {
    id: `artifact-ref-${artifact.id}-${Date.now()}`,
    kind: "file",
    label: displayTitle,
    detail: `产物 · ${safePath}`,
    filePath: safePath,
  };
}
