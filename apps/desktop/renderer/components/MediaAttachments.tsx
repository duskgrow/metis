import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowUpRight,
  FileText,
  Image as ImageIcon,
  X,
} from "lucide-react";
import { formatByteSize } from "../bridge/media-attachments";
import type { ParsedFileReference } from "../bridge/path-utils";
import type { MessageMediaAttachment, RendererBridge } from "../bridge/types";
import { useRegisterOverlay } from "../keyboard/context";

export interface LightboxImage {
  readonly src: string;
  readonly name?: string;
  readonly width?: number;
  readonly height?: number;
  readonly bytes?: number;
  readonly mediaType?: string;
  readonly onInspect?: () => void;
  readonly inspectLabel?: string;
}

export function ImageLightbox({
  item,
  onClose,
  onInspect,
  inspectLabel,
}: {
  item: LightboxImage | null;
  onClose: () => void;
  onInspect?: () => void;
  inspectLabel?: string;
}) {
  useRegisterOverlay(Boolean(item));

  useEffect(() => {
    if (!item) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [item, onClose]);

  if (!item) return null;

  const effectiveInspect = onInspect ?? item.onInspect;
  const effectiveInspectLabel =
    inspectLabel ?? item.inspectLabel ?? "在产物面板中查看";

  const metaParts: string[] = [];
  if (item.width && item.height) {
    metaParts.push(`${item.width} × ${item.height}`);
  }
  const sizeStr = formatByteSize(item.bytes);
  if (sizeStr) metaParts.push(sizeStr);
  if (item.mediaType) metaParts.push(item.mediaType);

  return (
    <div
      className="media-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={item.name ? `预览图片 ${item.name}` : "图片预览"}
      data-testid="media-lightbox"
      onClick={onClose}
    >
      <div
        className="media-lightbox-panel"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="media-lightbox-bar">
          <div className="media-lightbox-info">
            <span className="media-lightbox-title">
              {item.name || "图片附件"}
            </span>
            {metaParts.length > 0 && (
              <span className="media-lightbox-meta mono">
                {metaParts.join(" · ")}
              </span>
            )}
          </div>
          <div className="media-lightbox-actions">
            {effectiveInspect && (
              <button
                type="button"
                className="btn-secondary media-lightbox-inspect-btn"
                data-testid="media-lightbox-inspect"
                onClick={() => {
                  onClose();
                  effectiveInspect();
                }}
              >
                <span>{effectiveInspectLabel}</span>
                <ArrowUpRight size={13} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              className="icon-btn icon-btn-sm media-lightbox-close"
              onClick={onClose}
              aria-label="关闭图片预览"
              title="关闭 (Esc)"
            >
              <X size={15} />
            </button>
          </div>
        </div>
        <div className="media-lightbox-stage">
          <img
            src={item.src}
            alt={item.name || "图片预览"}
            className="media-lightbox-img"
          />
        </div>
      </div>
    </div>
  );
}

export function SessionImageThumb({
  item,
  hostId,
  sessionId,
  loadAttachment,
  onOpenLightbox,
}: {
  item: MessageMediaAttachment;
  hostId?: string;
  sessionId?: string;
  loadAttachment?: RendererBridge["getSessionAttachment"];
  onOpenLightbox?: (img: LightboxImage) => void;
}) {
  const [resolvedUrl, setResolvedUrl] = useState<string | null>(
    item.dataUrl ?? null,
  );
  const [status, setStatus] = useState<"ready" | "loading" | "error">(() =>
    item.dataUrl
      ? "ready"
      : item.attachmentId && hostId && sessionId && loadAttachment
        ? "loading"
        : item.attachmentId
          ? "loading"
          : "error",
  );
  const [retryNonce, setRetryNonce] = useState(0);
  const loadedRef = useRef<{
    key: string;
    url: string;
    retryNonce: number;
  } | null>(null);
  const origWidth = item.originalDimensions?.width;
  const origHeight = item.originalDimensions?.height;
  const attachmentKey =
    item.attachmentId && hostId && sessionId
      ? `${hostId}:${sessionId}:${item.attachmentId}`
      : null;

  useEffect(() => {
    if (item.dataUrl) {
      if (attachmentKey) {
        loadedRef.current = {
          key: attachmentKey,
          url: item.dataUrl,
          retryNonce,
        };
      }
      setResolvedUrl(item.dataUrl);
      setStatus("ready");
      return;
    }
    if (!item.attachmentId || !hostId || !sessionId || !loadAttachment) {
      setStatus(item.attachmentId ? "loading" : "error");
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
      attachmentId: item.attachmentId,
      mediaType: item.mediaType ?? "image/png",
      ...(item.bytes !== undefined ? { bytes: item.bytes } : {}),
      ...(item.width !== undefined ? { width: item.width } : {}),
      ...(item.height !== undefined ? { height: item.height } : {}),
      ...(item.name ? { name: item.name } : {}),
      ...(origWidth !== undefined && origHeight !== undefined
        ? { originalDimensions: { width: origWidth, height: origHeight } }
        : {}),
    })
      .then((res) => {
        if (cancelled) return;
        if (res?.dataUrl) {
          if (attachmentKey) {
            loadedRef.current = {
              key: attachmentKey,
              url: res.dataUrl,
              retryNonce,
            };
          }
          setResolvedUrl(res.dataUrl);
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
    item.dataUrl,
    item.attachmentId,
    item.mediaType,
    item.bytes,
    item.width,
    item.height,
    item.name,
    origWidth,
    origHeight,
    hostId,
    sessionId,
    loadAttachment,
    attachmentKey,
    retryNonce,
  ]);

  const titleParts = [
    item.name || "图片附件",
    item.width && item.height ? `${item.width}×${item.height}` : "",
    formatByteSize(item.bytes),
  ].filter(Boolean);
  const titleText = titleParts.join(" · ");

  if (status === "ready" && resolvedUrl) {
    return (
      <button
        type="button"
        className="msg-media-thumb"
        data-testid="message-image-thumb"
        data-attachment-id={item.attachmentId}
        title={titleText}
        aria-label={`查看大图 ${item.name || "图片附件"}`}
        onClick={() =>
          onOpenLightbox?.({
            src: resolvedUrl,
            name: item.name,
            width: item.originalDimensions?.width ?? item.width,
            height: item.originalDimensions?.height ?? item.height,
            bytes: item.bytes,
            mediaType: item.mediaType,
          })
        }
      >
        <img
          src={resolvedUrl}
          alt={item.name || "图片附件"}
          className="msg-media-thumb-img"
        />
      </button>
    );
  }

  if (status === "loading") {
    return (
      <div
        className="msg-media-thumb is-loading"
        data-testid="message-image-thumb"
        data-state="loading"
        data-attachment-id={item.attachmentId}
        title={titleText}
        aria-label={`正在加载 ${item.name || "图片"}`}
      >
        <ImageIcon size={16} className="msg-media-placeholder-icon" />
        <span className="msg-media-placeholder-label">
          {item.name || "加载图片中…"}
        </span>
      </div>
    );
  }

  const canRetry = Boolean(
    item.attachmentId && hostId && sessionId && loadAttachment,
  );
  if (canRetry) {
    return (
      <button
        type="button"
        className="msg-media-thumb is-error"
        data-testid="message-image-thumb"
        data-state="error"
        data-attachment-id={item.attachmentId}
        title={titleText ? `${titleText} · 点击重试` : "点击重试"}
        aria-label={`重试加载 ${item.name || "图片"}`}
        onClick={() => setRetryNonce((n) => n + 1)}
      >
        <AlertCircle size={15} className="msg-media-placeholder-icon" />
        <span className="msg-media-placeholder-label">
          {item.name
            ? `${item.name}（加载失败 · 点击重试）`
            : "图片加载失败 · 点击重试"}
        </span>
      </button>
    );
  }

  return (
    <div
      className="msg-media-thumb is-error"
      data-testid="message-image-thumb"
      data-state="error"
      data-attachment-id={item.attachmentId}
      title={titleText}
      role="status"
    >
      <AlertCircle size={15} className="msg-media-placeholder-icon" />
      <span className="msg-media-placeholder-label">
        {item.name ? `${item.name}（加载失败）` : "图片加载失败"}
      </span>
    </div>
  );
}

export function SessionMediaAttachmentGrid({
  attachments,
  hostId,
  sessionId,
  loadAttachment,
  onOpenLightbox,
  onOpenFile,
  onOpenAttachment,
}: {
  attachments: readonly MessageMediaAttachment[];
  hostId?: string;
  sessionId?: string;
  loadAttachment?: RendererBridge["getSessionAttachment"];
  onOpenLightbox?: (img: LightboxImage) => void;
  onOpenFile?: (target: ParsedFileReference) => void;
  onOpenAttachment?: (item: MessageMediaAttachment) => void;
}) {
  const images = attachments.filter((a) => a.kind === "image");
  const files = attachments.filter((a) => a.kind === "file");
  if (images.length === 0 && files.length === 0) return null;

  return (
    <div className="msg-media-wrap" data-testid="message-media-attachments">
      {images.length > 0 && (
        <div
          className={`msg-media-grid ${images.length === 1 ? "is-single" : ""}`}
        >
          {images.map((img) => (
            <SessionImageThumb
              key={img.id}
              item={img}
              hostId={hostId}
              sessionId={sessionId}
              loadAttachment={loadAttachment}
              onOpenLightbox={onOpenLightbox}
            />
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div className="msg-file-list">
          {files.map((f) => {
            const sizeStr = formatByteSize(f.bytes);
            const label = f.name || "文件附件";
            const rawPath = f.name?.trim() ?? "";
            const canClick = Boolean(
              onOpenAttachment || (onOpenFile && rawPath.length > 0),
            );
            const titleText = sizeStr ? `${label} · ${sizeStr}` : label;
            if (canClick) {
              return (
                <button
                  key={f.id}
                  type="button"
                  className="msg-file-chip clickable mono"
                  data-testid="message-file-chip"
                  title={`打开 ${titleText}`}
                  onClick={() => {
                    if (onOpenAttachment) onOpenAttachment(f);
                    else if (onOpenFile && rawPath) onOpenFile({ rawPath });
                  }}
                >
                  <FileText size={12} className="msg-file-icon" />
                  <span className="msg-file-name">{label}</span>
                  {sizeStr && <span className="msg-file-size">{sizeStr}</span>}
                </button>
              );
            }
            return (
              <span
                key={f.id}
                className="msg-file-chip mono"
                data-testid="message-file-chip"
                title={titleText}
              >
                <FileText size={12} className="msg-file-icon" />
                <span className="msg-file-name">{label}</span>
                {sizeStr && <span className="msg-file-size">{sizeStr}</span>}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}
