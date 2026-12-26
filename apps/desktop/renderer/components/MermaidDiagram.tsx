import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  Check,
  Code2,
  Copy,
  Eye,
  Maximize2,
  RotateCcw,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  PeleError,
  detectType,
  registered,
  render as renderSync,
  renderAsync,
  type DiagramType,
  type RenderOptions,
} from "pele/lazy";
import { writeClipboardText } from "../bridge/snapshot-utils";
import { useRegisterOverlay } from "../keyboard/context";

export const MERMAID_RENDER_OPTIONS: Readonly<RenderOptions> = {
  links: false,
  images: false,
  responsive: true,
  fontSize: 14,
};

export interface MermaidRenderOutput {
  readonly svg: string;
  readonly width: number;
  readonly height: number;
  readonly type: DiagramType;
  readonly mermaidType: string;
}

export interface MermaidDiagramProps {
  code: string;
  streaming?: boolean;
}

interface RenderedSnapshot extends MermaidRenderOutput {
  readonly source: string;
  readonly idPrefix: string;
}

const useIsomorphicLayoutEffect =
  typeof document !== "undefined" ? useLayoutEffect : useEffect;

const STREAM_DEBOUNCE_MS = 160;
const ERROR_SETTLE_MS = 220;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 5;

const DISALLOWED_SVG_TAGS = new Set([
  "script",
  "foreignobject",
  "iframe",
  "object",
  "embed",
  "audio",
  "video",
  "a",
  "animate",
  "animatemotion",
  "animatetransform",
  "set",
  "handler",
  "listener",
]);

const URL_ATTRS = new Set(["href", "xlink:href", "src", "action", "formaction"]);
const SAFE_FRAGMENT_REF_RE = /^#[a-zA-Z0-9_:-]+$/;
const CSS_COMMENT_RE = /\/\*[\s\S]*?\*\//g;
const UNSAFE_CSS_DECL_RE =
  /\\|(?:javascript|vbscript|data)\s*:|expression\s*\(|@import|url\s*\(\s*['"]?\s*(?!#)/i;
const ATTR_URL_FUNC_RE = /url\s*\(([^)]*)\)/gi;
const SAFE_CSS_URL_ARG_RE = /^\s*['"]?\s*#[a-zA-Z0-9_:-]+\s*['"]?\s*$/;

const DANGEROUS_PAIRED_TAG_RE =
  /<(script|foreignObject|iframe|object|embed|audio|video|animate|animateMotion|animateTransform|set|handler|listener)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const DANGEROUS_OPEN_OR_CLOSE_TAG_RE =
  /<\/?(script|foreignObject|iframe|object|embed|audio|video|animate|animateMotion|animateTransform|set|handler|listener)\b[^>]*\/?>/gi;
const ANCHOR_TAG_RE = /<\/?a\b[^>]*>/gi;
const EVENT_HANDLER_ATTR_RE =
  /\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const URL_ATTR_RE =
  /\s+(?:[a-zA-Z_][\w.-]*:)?(?:href|src|action|formaction)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
const STYLE_ATTR_RE = /\s+style\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
const STYLE_TAG_RE = /(<style\b[^>]*>)([\s\S]*?)(<\/style\s*>)/gi;
const PRESENTATION_URL_ATTR_RE =
  /\s+(?:fill|stroke|filter|clip-path|mask|marker-start|marker-mid|marker-end|cursor|shape-inside)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;

function hasUnsafeUrlReference(value: string): boolean {
  const stripped = value.replace(CSS_COMMENT_RE, "");
  if (stripped.includes("\\")) return true;
  if (/(?:javascript|vbscript|data)\s*:|expression\s*\(/i.test(stripped)) {
    return true;
  }
  ATTR_URL_FUNC_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ATTR_URL_FUNC_RE.exec(stripped)) !== null) {
    if (!SAFE_CSS_URL_ARG_RE.test(match[1] ?? "")) {
      return true;
    }
  }
  return false;
}

function sanitizeInlineStyleValue(styleText: string): string {
  const withoutComments = styleText.replace(CSS_COMMENT_RE, "");
  const safeDeclarations: string[] = [];
  for (const part of withoutComments.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (UNSAFE_CSS_DECL_RE.test(trimmed) || hasUnsafeUrlReference(trimmed)) {
      continue;
    }
    safeDeclarations.push(trimmed);
  }
  return safeDeclarations.join(";");
}

function sanitizeSvgStyleSheet(cssText: string): string {
  const withoutComments = cssText.replace(CSS_COMMENT_RE, "");
  // Drop any @import or @charset rules before rule-body filtering.
  const withoutAtImports = withoutComments.replace(/@import\b[^;{}]*(?:;|$)/gi, "");
  return withoutAtImports.replace(/\{([^{}]*)\}/g, (_match, body: string) => {
    const safeBody = sanitizeInlineStyleValue(body);
    return `{${safeBody}}`;
  });
}

/**
 * Defense-in-depth SVG markup sanitizer that runs in both Node and browser
 * environments. Pele already escapes labels and disables links/images when
 * `{ links: false, images: false }` is set; this layer enforces an explicit
 * blocklist over scripts, foreignObject, anchors, event handlers, `<style>`
 * exfiltration, and unsafe URL schemes / CSS expressions before any DOM adoption.
 */
export function sanitizeSvgMarkup(rawSvg: string): string {
  let cleaned = rawSvg;
  // Loop paired dangerous tag removal to a fixed point first so nested smuggling
  // like `<scr<script></script>ipt>alert(1)</script>` removes both tags AND body.
  for (let pass = 0; pass < 8; pass += 1) {
    const next = cleaned.replace(DANGEROUS_PAIRED_TAG_RE, "");
    if (next === cleaned) break;
    cleaned = next;
  }
  for (let pass = 0; pass < 8; pass += 1) {
    const next = cleaned
      .replace(DANGEROUS_OPEN_OR_CLOSE_TAG_RE, "")
      .replace(ANCHOR_TAG_RE, "")
      .replace(EVENT_HANDLER_ATTR_RE, "");
    if (next === cleaned) break;
    cleaned = next;
  }

  cleaned = cleaned.replace(
    URL_ATTR_RE,
    (match, dq?: string, sq?: string, bare?: string) => {
      const value = (dq ?? sq ?? bare ?? "").trim();
      return SAFE_FRAGMENT_REF_RE.test(value) ? match : "";
    },
  );

  cleaned = cleaned.replace(
    PRESENTATION_URL_ATTR_RE,
    (match, dq?: string, sq?: string) => {
      const value = dq ?? sq ?? "";
      return hasUnsafeUrlReference(value) ? "" : match;
    },
  );

  cleaned = cleaned.replace(STYLE_ATTR_RE, (_match, dq?: string, sq?: string) => {
    const quote = dq !== undefined ? '"' : "'";
    const raw = dq ?? sq ?? "";
    const sanitized = sanitizeInlineStyleValue(raw);
    return sanitized ? ` style=${quote}${sanitized}${quote}` : "";
  });

  cleaned = cleaned.replace(
    STYLE_TAG_RE,
    (_match, open: string, body: string, close: string) =>
      `${open}${sanitizeSvgStyleSheet(body)}${close}`,
  );

  return cleaned.trim();
}

function parseSanitizedSvgElement(
  rawSvg: string,
  doc: Document,
): SVGSVGElement | null {
  if (typeof DOMParser === "undefined") return null;
  const cleaned = sanitizeSvgMarkup(rawSvg);
  if (!cleaned) return null;

  const parsed = new DOMParser().parseFromString(cleaned, "image/svg+xml");
  if (parsed.querySelector("parsererror")) return null;

  const root = parsed.documentElement;
  if (!root || root.localName.toLowerCase() !== "svg") return null;

  const elements = [root, ...Array.from(root.querySelectorAll("*"))];
  for (const el of elements) {
    const tag = el.localName.toLowerCase();
    if (el !== root && DISALLOWED_SVG_TAGS.has(tag)) {
      el.remove();
      continue;
    }
    if (tag === "style") {
      el.textContent = sanitizeSvgStyleSheet(el.textContent ?? "");
    }
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const localName = attr.localName.toLowerCase();
      if (name.startsWith("on") || localName.startsWith("on")) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (URL_ATTRS.has(name) || URL_ATTRS.has(localName)) {
        if (!SAFE_FRAGMENT_REF_RE.test(attr.value.trim())) {
          el.removeAttribute(attr.name);
        }
        continue;
      }
      if (name === "style") {
        const safeStyle = sanitizeInlineStyleValue(attr.value);
        if (safeStyle) {
          el.setAttribute("style", safeStyle);
        } else {
          el.removeAttribute("style");
        }
        continue;
      }
      if (
        /url\s*\(/i.test(attr.value.replace(CSS_COMMENT_RE, "")) &&
        hasUnsafeUrlReference(attr.value)
      ) {
        el.removeAttribute(attr.name);
      }
    }
  }

  const imported = doc.importNode(root, true);
  return imported as unknown as SVGSVGElement;
}

function tryRenderMermaidSvgSync(
  code: string,
  options?: { readonly idPrefix?: string },
): MermaidRenderOutput | null {
  const trimmed = code.trim();
  if (!trimmed) return null;
  const detected = safeDetectDiagramType(trimmed);
  if (!detected || !registered(detected)) return null;

  const renderOpts: RenderOptions = options?.idPrefix
    ? { ...MERMAID_RENDER_OPTIONS, idPrefix: options.idPrefix }
    : { ...MERMAID_RENDER_OPTIONS };

  try {
    const result = renderSync(code, renderOpts);
    const svg = sanitizeSvgMarkup(result.svg);
    if (!svg.startsWith("<svg") || !svg.endsWith("</svg>")) {
      return null;
    }
    return {
      svg,
      width: result.width,
      height: result.height,
      type: result.type,
      mermaidType: result.mermaidType,
    };
  } catch {
    return null;
  }
}

export async function renderMermaidSvg(
  code: string,
  options?: { readonly idPrefix?: string },
): Promise<MermaidRenderOutput> {
  const renderOpts: RenderOptions = options?.idPrefix
    ? { ...MERMAID_RENDER_OPTIONS, idPrefix: options.idPrefix }
    : { ...MERMAID_RENDER_OPTIONS };

  const result = await renderAsync(code, renderOpts);
  const svg = sanitizeSvgMarkup(result.svg);
  if (!svg.startsWith("<svg") || !svg.endsWith("</svg>")) {
    throw new PeleError("Renderer did not produce a valid SVG root.", "semantic");
  }

  return {
    svg,
    width: result.width,
    height: result.height,
    type: result.type,
    mermaidType: result.mermaidType,
  };
}

export function formatMermaidError(error: unknown): string {
  if (error instanceof PeleError) {
    if (error.code === "unsupported-diagram") {
      return "未识别的 Mermaid 图表类型";
    }
    if (error.code === "limit") {
      return "图表内容超出安全渲染限制";
    }
    if (error.line > 0) {
      return `第 ${error.line} 行存在语法问题`;
    }
    const firstLine = error.message
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    if (firstLine) {
      return firstLine.length > 120 ? `${firstLine.slice(0, 117)}...` : firstLine;
    }
  }
  return "语法未能解析";
}

function safeDetectDiagramType(source: string): DiagramType | null {
  if (!source) return null;
  try {
    return detectType(source);
  } catch {
    return null;
  }
}

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value));
}

function SafeSvgHost({
  svg,
  className,
  fillBox = false,
}: {
  svg: string;
  className: string;
  fillBox?: boolean;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);

  useIsomorphicLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const svgEl = parseSanitizedSvgElement(svg, host.ownerDocument);
    if (svgEl) {
      if (fillBox) {
        svgEl.style.width = "100%";
        svgEl.style.height = "100%";
        svgEl.style.maxWidth = "none";
      }
      host.replaceChildren(svgEl);
    } else {
      host.replaceChildren();
    }
    return () => {
      host.replaceChildren();
    };
  }, [svg, fillBox]);

  return <div ref={hostRef} className={className} />;
}

interface MermaidLightboxProps {
  open: boolean;
  rendered: RenderedSnapshot | null;
  copied: boolean;
  onCopy: () => void;
  onClose: () => void;
}

function MermaidLightbox({
  open,
  rendered,
  copied,
  onCopy,
  onClose,
}: MermaidLightboxProps) {
  useRegisterOverlay(open);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const panelPointerDownRef = useRef(false);
  const [scale, setScale] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);

  const naturalWidth = rendered && rendered.width > 0 ? rendered.width : 640;
  const naturalHeight = rendered && rendered.height > 0 ? rendered.height : 360;

  const computeFitScale = useCallback((): number => {
    const stage = stageRef.current;
    if (!stage) return 1;
    const availW = Math.max(120, stage.clientWidth - 64);
    const availH = Math.max(120, stage.clientHeight - 64);
    const ratio = Math.min(availW / naturalWidth, availH / naturalHeight);
    return clampZoom(Math.min(1.6, ratio));
  }, [naturalHeight, naturalWidth]);

  const resetView = useCallback(() => {
    setScale(computeFitScale());
    setPan({ x: 0, y: 0 });
  }, [computeFitScale]);

  const zoomBy = useCallback((factor: number) => {
    setScale((prev) => clampZoom(prev * factor));
  }, []);

  const layoutKey = rendered
    ? `${rendered.source}\0${naturalWidth}x${naturalHeight}`
    : null;

  useEffect(() => {
    if (!open) {
      panelPointerDownRef.current = false;
      dragRef.current = null;
      setDragging(false);
      return;
    }
    if (!layoutKey) return;
    const rafId = window.requestAnimationFrame(() => {
      resetView();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [open, layoutKey, resetView]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onClose();
        return;
      }
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        zoomBy(1.25);
        return;
      }
      if (e.key === "-") {
        e.preventDefault();
        zoomBy(0.8);
        return;
      }
      if (e.key === "0") {
        e.preventDefault();
        resetView();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onClose, resetView, zoomBy]);

  useEffect(() => {
    if (!open) return;
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const clampedDelta = Math.min(Math.max(e.deltaY, -180), 180);
      const factor = Math.exp(-clampedDelta * 0.0022);
      setScale((prev) => clampZoom(prev * factor));
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [open]);

  const handlePointerDown = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      dragRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        originX: pan.x,
        originY: pan.y,
      };
      setDragging(true);
      e.currentTarget.setPointerCapture(e.pointerId);
    },
    [pan.x, pan.y],
  );

  const handlePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      setPan({
        x: drag.originX + (e.clientX - drag.startX),
        y: drag.originY + (e.clientY - drag.startY),
      });
    },
    [],
  );

  const handlePointerEnd = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== e.pointerId) return;
      dragRef.current = null;
      setDragging(false);
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    },
    [],
  );

  const handleDoubleClick = useCallback(() => {
    const fit = computeFitScale();
    if (Math.abs(scale - fit) > 0.08 || Math.abs(pan.x) > 4 || Math.abs(pan.y) > 4) {
      resetView();
    } else {
      setScale(clampZoom(Math.max(1.5, fit * 1.6)));
    }
  }, [computeFitScale, pan.x, pan.y, resetView, scale]);

  if (!open || !rendered || typeof document === "undefined") return null;

  const zoomPercent = Math.round(scale * 100);
  const scaledW = Math.max(1, Math.round(naturalWidth * scale));
  const scaledH = Math.max(1, Math.round(naturalHeight * scale));

  return createPortal(
    <div
      className="md-mermaid-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="放大查看 Mermaid 图表"
      data-testid="mermaid-lightbox"
      onPointerDown={(e) => {
        if (e.target === e.currentTarget) {
          panelPointerDownRef.current = false;
        }
      }}
      onClick={(e) => {
        if (panelPointerDownRef.current) {
          panelPointerDownRef.current = false;
          return;
        }
        if (e.target === e.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="md-mermaid-lightbox-panel"
        onPointerDown={() => {
          panelPointerDownRef.current = true;
        }}
        onClick={(e) => {
          panelPointerDownRef.current = false;
          e.stopPropagation();
        }}
      >
        <div className="md-mermaid-lightbox-bar">
          <div className="md-mermaid-lightbox-title">
            <span>Mermaid</span>
            <span className="md-mermaid-lightbox-type mono">
              {rendered.type}
            </span>
          </div>
          <div className="md-mermaid-lightbox-controls">
            <button
              type="button"
              className="md-mermaid-tool-btn"
              onClick={() => zoomBy(0.8)}
              disabled={scale <= MIN_ZOOM + 0.01}
              aria-label="缩小"
              title="缩小 (-)"
            >
              <ZoomOut size={14} />
            </button>
            <span className="md-mermaid-zoom-readout mono tnum">
              {zoomPercent}%
            </span>
            <button
              type="button"
              className="md-mermaid-tool-btn"
              onClick={() => zoomBy(1.25)}
              disabled={scale >= MAX_ZOOM - 0.01}
              aria-label="放大"
              title="放大 (+)"
            >
              <ZoomIn size={14} />
            </button>
            <button
              type="button"
              className="md-mermaid-tool-btn"
              onClick={resetView}
              aria-label="适应视图"
              title="适应视图 (0)"
            >
              <RotateCcw size={13} />
            </button>
            <span className="md-mermaid-lightbox-sep" aria-hidden="true" />
            <button
              type="button"
              className={`md-mermaid-tool-btn ${copied ? "copied" : ""}`.trim()}
              onClick={onCopy}
              aria-label="复制 Mermaid 代码"
              title={copied ? "已复制" : "复制代码"}
            >
              {copied ? <Check size={14} /> : <Copy size={14} />}
            </button>
            <button
              type="button"
              className="md-mermaid-tool-btn"
              onClick={onClose}
              aria-label="关闭放大视图"
              title="关闭 (Esc)"
            >
              <X size={15} />
            </button>
          </div>
        </div>
        <div
          ref={stageRef}
          className={`md-mermaid-lightbox-stage ${dragging ? "is-dragging" : ""}`.trim()}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
          onDoubleClick={handleDoubleClick}
        >
          <div
            className="md-mermaid-lightbox-canvas"
            style={{
              width: `${scaledW}px`,
              height: `${scaledH}px`,
              transform: `translate3d(${pan.x}px, ${pan.y}px, 0)`,
            }}
          >
            <SafeSvgHost
              svg={rendered.svg}
              className="md-mermaid-svg"
              fillBox={true}
            />
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

export function MermaidDiagram({
  code,
  streaming = false,
}: MermaidDiagramProps) {
  const rawId = useId();
  const idPrefix = `metis-mmd-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const cleanCode = code.replace(/\n$/, "");
  const trimmedCode = cleanCode.trim();

  // Desktop is a client-only createRoot SPA (no hydrateRoot SSR hydration), so
  // synchronously priming already-registered pele diagram types when `document`
  // exists eliminates initial raw-code flicker while keeping Node SSR tests pending.
  const [rendered, setRendered] = useState<RenderedSnapshot | null>(() => {
    if (typeof document === "undefined" || streaming || !trimmedCode) {
      return null;
    }
    const syncResult = tryRenderMermaidSvgSync(cleanCode, { idPrefix });
    return syncResult ? { ...syncResult, source: cleanCode, idPrefix } : null;
  });
  const [settledError, setSettledError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"diagram" | "source">("diagram");
  const [expanded, setExpanded] = useState(false);
  const [copied, setCopied] = useState(false);

  const copyTimerRef = useRef<number | undefined>(undefined);
  const renderSeqRef = useRef(0);
  const renderedRef = useRef<RenderedSnapshot | null>(rendered);
  renderedRef.current = rendered;

  useEffect(
    () => () => {
      if (copyTimerRef.current !== undefined) {
        window.clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    if (!trimmedCode) {
      setRendered(null);
      setSettledError(null);
      setExpanded(false);
      return;
    }

    if (
      renderedRef.current !== null &&
      renderedRef.current.source === cleanCode &&
      renderedRef.current.idPrefix === idPrefix
    ) {
      setSettledError(null);
      return;
    }

    if (streaming) {
      setSettledError(null);
    }

    let cancelled = false;
    let renderTimer: number | undefined;
    let errorTimer: number | undefined;

    const runRender = () => {
      const seq = ++renderSeqRef.current;
      void renderMermaidSvg(cleanCode, { idPrefix }).then(
        (result) => {
          if (cancelled || seq !== renderSeqRef.current) return;
          setRendered((prev) =>
            prev &&
            prev.source === cleanCode &&
            prev.idPrefix === idPrefix &&
            prev.svg === result.svg &&
            prev.width === result.width &&
            prev.height === result.height &&
            prev.type === result.type &&
            prev.mermaidType === result.mermaidType
              ? prev
              : { ...result, source: cleanCode, idPrefix },
          );
          setSettledError(null);
        },
        (err: unknown) => {
          if (cancelled || seq !== renderSeqRef.current) return;
          if (streaming) return;
          const message = formatMermaidError(err);
          errorTimer = window.setTimeout(() => {
            if (cancelled || seq !== renderSeqRef.current) return;
            const keepsCurrent =
              renderedRef.current !== null &&
              renderedRef.current.source === cleanCode;
            if (!keepsCurrent) {
              setExpanded(false);
            }
            setRendered((prev) =>
              prev && prev.source === cleanCode ? prev : null,
            );
            setSettledError(message);
          }, ERROR_SETTLE_MS);
        },
      );
    };

    const delayMs =
      streaming || renderedRef.current !== null ? STREAM_DEBOUNCE_MS : 0;
    if (delayMs > 0) {
      renderTimer = window.setTimeout(runRender, delayMs);
    } else {
      runRender();
    }

    return () => {
      cancelled = true;
      if (renderTimer !== undefined) window.clearTimeout(renderTimer);
      if (errorTimer !== undefined) window.clearTimeout(errorTimer);
    };
  }, [cleanCode, idPrefix, streaming, trimmedCode]);

  const handleCopy = useCallback(() => {
    void writeClipboardText(cleanCode);
    setCopied(true);
    if (copyTimerRef.current !== undefined) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = undefined;
    }, 1600);
  }, [cleanCode]);

  const handleToggleView = useCallback(() => {
    setViewMode((prev) => (prev === "diagram" ? "source" : "diagram"));
  }, []);

  const handleCloseLightbox = useCallback(() => {
    setExpanded(false);
  }, []);

  const hasDiagram = rendered !== null;
  const showError = !streaming && settledError !== null && !hasDiagram;
  const showDiagram = hasDiagram && viewMode === "diagram";
  const detectedType = rendered?.type ?? safeDetectDiagramType(trimmedCode);
  const toolbarPinned = copied || viewMode === "source" || showError;

  return (
    <div
      className="md-mermaid-block"
      data-testid="mermaid-diagram"
      data-state={
        showDiagram
          ? "ready"
          : showError
            ? "error"
            : hasDiagram
              ? "source"
              : "pending"
      }
      data-diagram-type={detectedType ?? undefined}
    >
      <div
        className={`md-mermaid-toolbar ${toolbarPinned ? "is-visible" : ""}`.trim()}
      >
        {hasDiagram && (
          <button
            type="button"
            className={`md-mermaid-tool-btn ${viewMode === "source" ? "active" : ""}`.trim()}
            onClick={handleToggleView}
            aria-label={viewMode === "diagram" ? "查看 Mermaid 源码" : "查看 Mermaid 图表"}
            aria-pressed={viewMode === "source"}
            title={viewMode === "diagram" ? "查看源码" : "查看图表"}
            data-testid="mermaid-toggle-source-btn"
          >
            {viewMode === "diagram" ? <Code2 size={14} /> : <Eye size={14} />}
          </button>
        )}
        <button
          type="button"
          className={`md-mermaid-tool-btn ${copied ? "copied" : ""}`.trim()}
          onClick={handleCopy}
          aria-label="复制 Mermaid 代码"
          title={copied ? "已复制" : "复制代码"}
          data-testid="mermaid-copy-btn"
        >
          {copied ? <Check size={14} /> : <Copy size={14} />}
        </button>
        {hasDiagram && (
          <button
            type="button"
            className="md-mermaid-tool-btn"
            onClick={() => setExpanded(true)}
            aria-label="放大查看图表"
            title="放大查看"
            data-testid="mermaid-expand-btn"
          >
            <Maximize2 size={13} />
          </button>
        )}
      </div>

      {showDiagram ? (
        <div className="md-mermaid-stage">
          <SafeSvgHost svg={rendered.svg} className="md-mermaid-svg" />
        </div>
      ) : (
        <div className="md-mermaid-source-wrap">
          {showError ? (
            <div
              className="md-mermaid-error-bar"
              role="status"
              data-testid="mermaid-error-notice"
            >
              <AlertCircle size={13} className="md-mermaid-error-icon" />
              <span
                className="md-mermaid-error-text"
                title={`Mermaid 图表未能渲染：${settledError}`}
              >
                Mermaid 图表未能渲染：{settledError}
              </span>
            </div>
          ) : (
            <div className="md-mermaid-meta-bar mono">
              <span>{detectedType ? `mermaid · ${detectedType}` : "mermaid"}</span>
            </div>
          )}
          <pre className="md-code-pre mono">
            <code className="mono">{cleanCode}</code>
          </pre>
        </div>
      )}

      <MermaidLightbox
        open={expanded && hasDiagram}
        rendered={rendered}
        copied={copied}
        onCopy={handleCopy}
        onClose={handleCloseLightbox}
      />
    </div>
  );
}
