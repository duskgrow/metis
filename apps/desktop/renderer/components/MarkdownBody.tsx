import {
  Children,
  cloneElement,
  createContext,
  Fragment,
  isValidElement,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react";
import Markdown, {
  defaultUrlTransform,
  type Components,
  type ExtraProps,
  type Options as ReactMarkdownOptions,
  type UrlTransform,
} from "react-markdown";
import rehypeKatex from "rehype-katex";
import remarkCjkFriendly from "remark-cjk-friendly";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Image as ImageIcon,
  ImageOff,
  Info,
  Lightbulb,
  MessageSquareWarning,
  OctagonAlert,
  WrapText,
} from "lucide-react";
import {
  parseFileReferenceHref,
  parseInlineCodeFileRef,
  type ParsedFileReference,
} from "../bridge/path-utils";
import { writeClipboardText } from "../bridge/snapshot-utils";
import { slugifyHeading } from "./artifacts-outline";
import { renderHighlightedLineTokens } from "./code-surface/CodeSurface";
import { useHighlightedCodeLines } from "./code-surface/lezer-highlighter";
import {
  completeStreamingMarkdown,
  normalizeLatexDelimiters,
} from "./markdown-preprocess";
import { MermaidDiagram } from "./MermaidDiagram";
import "../styles/stream.css";

const CODE_BLOCK_COLLAPSE_THRESHOLD = 40;
const CODE_BLOCK_COLLAPSED_LINES = 20;

const CJK_SCRIPT_CHAR_RE =
  /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/;
const LATIN_LETTER_RE = /[A-Za-z]/;
const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const MAX_LANG_DETECT_CHARS = 65_536;

/**
 * Strip single-line backtick inline code spans in strict linear O(N) time,
 * avoiding regex backtracking on long unclosed backtick runs.
 */
function stripInlineCodeLinear(input: string): string {
  if (!input.includes("`")) return input;
  const len = input.length;
  let out = "";
  let cursor = 0;
  let i = 0;

  while (i < len) {
    if (input.charCodeAt(i) !== 0x60) {
      i += 1;
      continue;
    }
    let openEnd = i;
    while (openEnd < len && input.charCodeAt(openEnd) === 0x60) {
      openEnd += 1;
    }
    const lineEnd = input.indexOf("\n", openEnd);
    const searchLimit = lineEnd === -1 ? len : lineEnd;
    const closeStart = input.indexOf("`", openEnd);
    if (closeStart !== -1 && closeStart < searchLimit) {
      let closeEnd = closeStart;
      while (closeEnd < searchLimit && input.charCodeAt(closeEnd) === 0x60) {
        closeEnd += 1;
      }
      if (i > cursor) {
        out += input.slice(cursor, i);
      }
      out += " ";
      cursor = closeEnd;
      i = closeEnd;
    } else {
      // No closing backtick on this line: skip directly to end of line.
      i = searchLimit;
    }
  }

  if (cursor === 0) return input;
  if (cursor < len) out += input.slice(cursor);
  return out;
}

/**
 * Detect whether the primary prose script of a message is English (`"en"`) or
 * CJK (`"zh"`), ignoring fenced code blocks, inline code spans, and URLs so
 * `:lang(en)` vs `:lang(zh)` line-height rules activate accurately per turn.
 */
export function detectPrimaryTextLang(text: string): "zh" | "en" {
  if (!text || !text.trim()) return "zh";

  const sample =
    text.length > MAX_LANG_DETECT_CHARS
      ? text.slice(0, MAX_LANG_DETECT_CHARS)
      : text;
  const lines = sample.replace(/\r\n?/g, "\n").split("\n");
  const proseLines: string[] = [];
  let activeFence: { readonly char: "`" | "~"; readonly length: number } | null =
    null;

  for (const line of lines) {
    if (activeFence !== null) {
      const trimmed = line.replace(/^ {0,3}/, "");
      if (trimmed.startsWith(activeFence.char)) {
        let run = 0;
        while (run < trimmed.length && trimmed[run] === activeFence.char) {
          run += 1;
        }
        if (run >= activeFence.length && trimmed.slice(run).trim() === "") {
          activeFence = null;
        }
      }
      continue;
    }

    const fenceMatch = FENCE_LINE_RE.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      const info = fenceMatch[2] ?? "";
      const char = marker[0] as "`" | "~";
      if (!(char === "`" && info.includes("`"))) {
        activeFence = { char, length: marker.length };
        continue;
      }
    }

    proseLines.push(line);
  }

  const stripped = stripInlineCodeLinear(proseLines.join("\n"))
    // Strip markdown link targets `](...)` while keeping visible label text
    .replace(/\]\([^)\n]*\)/g, "]")
    // Strip bare URLs
    .replace(/https?:\/\/\S+/gi, " ");

  let cjkCount = 0;
  let latinCount = 0;
  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i]!;
    if (CJK_SCRIPT_CHAR_RE.test(ch)) {
      cjkCount += 1;
    } else if (LATIN_LETTER_RE.test(ch)) {
      latinCount += 1;
    }
  }

  if (latinCount === 0) return "zh";
  const total = cjkCount + latinCount;
  if (latinCount > cjkCount && cjkCount / total < 0.08) {
    return "en";
  }
  return "zh";
}

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
}

const HEADING_TAGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);

function extractHastText(node: HastNode): string {
  if (node.type === "text" && typeof node.value === "string") {
    return node.value;
  }
  if (!node.children || node.children.length === 0) return "";
  let out = "";
  for (const child of node.children) {
    out += extractHastText(child);
  }
  return out;
}

function rehypeHeadingIds() {
  return (tree: HastNode) => {
    const usedIds = new Set<string>();
    const visit = (node: HastNode) => {
      if (
        node.type === "element" &&
        node.tagName &&
        HEADING_TAGS.has(node.tagName)
      ) {
        const props = node.properties ?? {};
        const existingId =
          typeof props.id === "string" && props.id.trim().length > 0
            ? props.id.trim()
            : null;
        if (existingId) {
          usedIds.add(existingId);
        } else {
          const base = slugifyHeading(extractHastText(node));
          let candidate = base;
          if (usedIds.has(candidate)) {
            let suffix = 2;
            while (usedIds.has(`${base}-${suffix}`)) {
              suffix += 1;
            }
            candidate = `${base}-${suffix}`;
          }
          usedIds.add(candidate);
          node.properties = { ...props, id: candidate };
        }
      }
      if (node.children) {
        for (const child of node.children) {
          visit(child);
        }
      }
    };
    visit(tree);
  };
}

function transformSoftBreaksInNode(node: MdastNode): void {
  if (!node.children || node.children.length === 0) return;
  if (
    node.type === "code" ||
    node.type === "inlineCode" ||
    node.type === "html" ||
    node.type === "math" ||
    node.type === "inlineMath"
  ) {
    return;
  }
  const nextChildren: MdastNode[] = [];
  let changed = false;
  for (const child of node.children) {
    if (
      child.type === "text" &&
      typeof child.value === "string" &&
      child.value.includes("\n")
    ) {
      const segments = child.value.split(/\r?\n/);
      for (let i = 0; i < segments.length; i += 1) {
        const seg = segments[i]!;
        if (seg.length > 0) {
          nextChildren.push({ type: "text", value: seg });
        }
        if (i < segments.length - 1) {
          nextChildren.push({ type: "break" });
        }
      }
      changed = true;
    } else {
      transformSoftBreaksInNode(child);
      nextChildren.push(child);
    }
  }
  if (changed) {
    node.children = nextChildren;
  }
}

function remarkSoftBreaks() {
  return (tree: MdastNode) => {
    transformSoftBreaksInNode(tree);
  };
}

const REHYPE_KATEX_OPTIONS = {
  strict: false,
  trust: false,
  maxExpand: 1000,
  maxSize: 100,
  errorColor: "var(--metis-status-danger)",
} as const;

const REMARK_PLUGINS_DEFAULT: NonNullable<ReactMarkdownOptions["remarkPlugins"]> = [
  remarkGfm,
  remarkCjkFriendly,
  remarkMath,
];
const REMARK_PLUGINS_COMPACT: NonNullable<ReactMarkdownOptions["remarkPlugins"]> = [
  remarkGfm,
  remarkCjkFriendly,
  remarkMath,
  remarkSoftBreaks,
];
const REHYPE_PLUGINS: NonNullable<ReactMarkdownOptions["rehypePlugins"]> = [
  rehypeHeadingIds,
  [rehypeKatex, REHYPE_KATEX_OPTIONS],
];

type AlertKind = "note" | "tip" | "important" | "warning" | "caution";

const ALERT_META: Readonly<
  Record<AlertKind, { readonly label: string }>
> = {
  note: { label: "注记" },
  tip: { label: "提示" },
  important: { label: "重要" },
  warning: { label: "警告" },
  caution: { label: "注意" },
};

const ALERT_MARKER_RE =
  /^[ \t]*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\r?\n|[ \t]+|$)/i;

function renderAlertIcon(kind: AlertKind): ReactNode {
  switch (kind) {
    case "note":
      return <Info size={13} className="md-callout-icon" aria-hidden="true" />;
    case "tip":
      return (
        <Lightbulb size={13} className="md-callout-icon" aria-hidden="true" />
      );
    case "important":
      return (
        <MessageSquareWarning
          size={13}
          className="md-callout-icon"
          aria-hidden="true"
        />
      );
    case "warning":
      return (
        <AlertTriangle
          size={13}
          className="md-callout-icon"
          aria-hidden="true"
        />
      );
    case "caution":
      return (
        <OctagonAlert
          size={13}
          className="md-callout-icon"
          aria-hidden="true"
        />
      );
  }
}

function isBrElement(node: ReactNode): boolean {
  return isValidElement(node) && node.type === "br";
}

function parseAlertBlockquote(
  children: ReactNode,
): { readonly kind: AlertKind; readonly body: ReactNode[] } | null {
  const childList = Children.toArray(children);
  const firstIdx = childList.findIndex(
    (item) => !(typeof item === "string" && item.trim() === ""),
  );
  if (firstIdx === -1) return null;

  const firstEl = childList[firstIdx];
  if (
    !isValidElement<{ children?: ReactNode }>(firstEl) ||
    firstEl.type !== "p"
  ) {
    return null;
  }

  const pChildren = Children.toArray(firstEl.props.children);
  if (pChildren.length === 0 || typeof pChildren[0] !== "string") {
    return null;
  }

  const firstText = pChildren[0];
  const match = ALERT_MARKER_RE.exec(firstText);
  if (!match) return null;

  const matchedAll = match[0].length === firstText.length;
  const endedAtBoundary =
    match[0].endsWith("\n") || /[ \t]$/.test(match[0]);
  if (
    matchedAll &&
    !endedAtBoundary &&
    pChildren.length > 1 &&
    !isBrElement(pChildren[1])
  ) {
    return null;
  }

  const kind = match[1]!.toLowerCase() as AlertKind;
  const remainder = firstText.slice(match[0].length);
  const nextPChildren: ReactNode[] = [];
  if (remainder.length > 0) {
    nextPChildren.push(remainder);
  }

  let restStart = 1;
  if (remainder.length === 0 && restStart < pChildren.length && isBrElement(pChildren[restStart])) {
    restStart += 1;
  }
  for (let i = restStart; i < pChildren.length; i += 1) {
    const item = pChildren[i];
    if (
      nextPChildren.length === 0 &&
      typeof item === "string" &&
      item.startsWith("\n")
    ) {
      const cleaned = item.replace(/^\r?\n/, "");
      if (cleaned.length > 0) nextPChildren.push(cleaned);
      continue;
    }
    nextPChildren.push(item);
  }

  const hasMeaningfulP = nextPChildren.some(
    (item) => !(typeof item === "string" && item.trim() === ""),
  );

  const body: ReactNode[] = [];
  if (hasMeaningfulP) {
    body.push(cloneElement(firstEl, { key: firstEl.key ?? "alert-p" }, nextPChildren));
  }
  for (let i = firstIdx + 1; i < childList.length; i += 1) {
    const item = childList[i];
    if (body.length === 0 && typeof item === "string" && item.trim() === "") {
      continue;
    }
    body.push(item);
  }
  while (
    body.length > 0 &&
    typeof body[body.length - 1] === "string" &&
    (body[body.length - 1] as string).trim() === ""
  ) {
    body.pop();
  }

  return { kind, body };
}

function extractText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (isValidElement<{ children?: ReactNode }>(node))
    return extractText(node.props.children);
  return "";
}

interface CodeBlockProps {
  language: string;
  code: string;
}

function CodeBlock({ language, code }: CodeBlockProps) {
  const [copied, setCopied] = useState(false);
  const [wrapped, setWrapped] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const cleanCode = code.replace(/\n$/, "");

  const { lines, languageLabel } = useHighlightedCodeLines(
    cleanCode,
    language || null,
    Boolean(language),
  );

  useEffect(
    () => () => {
      if (copyTimerRef.current !== undefined)
        window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const totalLines = lines.length;
  const canCollapse = totalLines > CODE_BLOCK_COLLAPSE_THRESHOLD;
  const isCollapsed = canCollapse && collapsed;
  const visibleLines = isCollapsed
    ? lines.slice(0, CODE_BLOCK_COLLAPSED_LINES)
    : lines;
  const hiddenLines = isCollapsed ? totalLines - CODE_BLOCK_COLLAPSED_LINES : 0;

  const handleCopy = () => {
    void writeClipboardText(cleanCode);
    setCopied(true);
    if (copyTimerRef.current !== undefined)
      window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = undefined;
    }, 1600);
  };

  return (
    <div
      className="md-code-block"
      data-language={languageLabel ?? (language || undefined)}
      data-wrapped={wrapped ? "true" : undefined}
      data-collapsed={isCollapsed ? "true" : undefined}
    >
      <div className="md-code-header">
        <span className="md-code-lang">{language || "text"}</span>
        <div className="md-code-actions">
          {canCollapse && (
            <button
              type="button"
              className="md-code-action-btn"
              onClick={() => setCollapsed((v) => !v)}
              aria-expanded={!isCollapsed}
              data-testid="md-code-collapse-toggle"
              title={
                isCollapsed
                  ? `展开全部 ${totalLines} 行`
                  : `折叠代码（共 ${totalLines} 行）`
              }
            >
              {isCollapsed ? (
                <ChevronRight size={12} aria-hidden="true" />
              ) : (
                <ChevronDown size={12} aria-hidden="true" />
              )}
              <span>{isCollapsed ? `展开 (${totalLines} 行)` : "折叠"}</span>
            </button>
          )}
          <button
            type="button"
            className={`md-code-action-btn${wrapped ? " active" : ""}`}
            onClick={() => setWrapped((v) => !v)}
            aria-pressed={wrapped}
            data-testid="md-code-wrap-toggle"
            title={wrapped ? "取消自动换行" : "切换自动换行"}
          >
            <WrapText size={12} aria-hidden="true" />
            <span>换行</span>
          </button>
          <button
            type="button"
            className={`md-code-action-btn md-code-copy${copied ? " copied" : ""}`}
            onClick={handleCopy}
            aria-label="复制代码块"
            title="复制代码"
          >
            {copied ? <Check size={12} /> : <Copy size={12} />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        </div>
      </div>
      <pre className={`md-code-pre mono${wrapped ? " is-wrapped" : ""}`}>
        <code className="mono">
          {visibleLines.map((line, idx) => (
            <Fragment key={idx}>
              {idx > 0 ? "\n" : null}
              {line.length === 0 ? null : renderHighlightedLineTokens(line)}
            </Fragment>
          ))}
        </code>
      </pre>
      {isCollapsed && (
        <button
          type="button"
          className="md-code-expand-bar"
          onClick={() => setCollapsed(false)}
          data-testid="md-code-expand-bar"
        >
          展开其余 {hiddenLines} 行（共 {totalLines} 行）
        </button>
      )}
    </div>
  );
}

interface MarkdownCallbacksContextValue {
  readonly onOpenFile?: (target: ParsedFileReference) => void;
  readonly resolveImageSrc?: (rawSrc: string) => Promise<string | null>;
}

const DEFAULT_MARKDOWN_CALLBACKS: MarkdownCallbacksContextValue = {};
const InsideLinkContext = createContext(false);
const MarkdownStreamingContext = createContext(false);
const MarkdownCallbacksContext = createContext<MarkdownCallbacksContextValue>(
  DEFAULT_MARKDOWN_CALLBACKS,
);

function MarkdownMermaidBlock({ code }: { code: string }) {
  const streaming = useContext(MarkdownStreamingContext);
  return <MermaidDiagram code={code} streaming={streaming} />;
}

const BLOCKED_URL_SCHEME_RE = /^(?:javascript|vbscript):/i;
const DATA_URL_SCHEME_RE = /^data:/i;
const FILE_URL_SCHEME_RE = /^file:/i;
const DIRECT_IMAGE_URL_RE = /^(?:https?:\/\/|blob:)/i;
const SAFE_IMAGE_DATA_URL_RE =
  /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp|x-icon|avif|svg\+xml);base64,[A-Za-z0-9+/=]+$/i;
const WINDOWS_DRIVE_PATH_RE = /^[a-zA-Z]:[\\/]/;
const GENERIC_URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;

function isDirectRenderableImageSrc(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const schemeProbe = trimmed.replace(/[\u0000-\u0020]+/g, "");
  if (BLOCKED_URL_SCHEME_RE.test(schemeProbe)) return false;
  if (DIRECT_IMAGE_URL_RE.test(trimmed)) return true;
  return SAFE_IMAGE_DATA_URL_RE.test(trimmed);
}

function isLocalImageSrc(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const schemeProbe = trimmed.replace(/[\u0000-\u0020]+/g, "");
  if (
    BLOCKED_URL_SCHEME_RE.test(schemeProbe) ||
    DATA_URL_SCHEME_RE.test(schemeProbe) ||
    DIRECT_IMAGE_URL_RE.test(trimmed) ||
    trimmed.startsWith("//")
  ) {
    return false;
  }
  if (FILE_URL_SCHEME_RE.test(schemeProbe) || WINDOWS_DRIVE_PATH_RE.test(trimmed)) {
    return true;
  }
  return !GENERIC_URI_SCHEME_RE.test(schemeProbe);
}

function formatFileRefTooltip(parsed: ParsedFileReference): string {
  const lineSuffix =
    parsed.startLine !== undefined
      ? parsed.endLine !== undefined && parsed.endLine !== parsed.startLine
        ? `:${parsed.startLine}-${parsed.endLine}`
        : `:${parsed.startLine}`
      : "";
  return `打开文件 ${parsed.rawPath}${lineSuffix}`;
}

export function createMarkdownUrlTransform(options: {
  readonly allowFileHref: boolean;
  readonly allowLocalImageSrc: boolean;
}): UrlTransform {
  return (url, key) => {
    const trimmed = url.trim();
    if (!trimmed) return "";
    const schemeProbe = trimmed.replace(/[\u0000-\u0020]+/g, "");
    if (BLOCKED_URL_SCHEME_RE.test(schemeProbe)) {
      return "";
    }
    if (key === "src") {
      if (isDirectRenderableImageSrc(trimmed)) {
        return trimmed;
      }
      if (DATA_URL_SCHEME_RE.test(schemeProbe)) {
        return "";
      }
      if (options.allowLocalImageSrc && isLocalImageSrc(trimmed)) {
        return trimmed;
      }
      if (FILE_URL_SCHEME_RE.test(schemeProbe)) {
        return "";
      }
      return defaultUrlTransform(url);
    }
    if (DATA_URL_SCHEME_RE.test(schemeProbe)) {
      return "";
    }
    if (
      key === "href" &&
      options.allowFileHref &&
      parseFileReferenceHref(trimmed)
    ) {
      return trimmed;
    }
    return defaultUrlTransform(url);
  };
}

export const markdownUrlTransform: UrlTransform = createMarkdownUrlTransform({
  allowFileHref: true,
  allowLocalImageSrc: true,
});

type LocalImageState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly resolvedSrc: string }
  | { readonly status: "error" };

interface MarkdownLocalImageProps {
  readonly rawSrc: string;
  readonly alt: string;
  readonly title?: string;
  readonly resolveImageSrc: (rawSrc: string) => Promise<string | null>;
}

function MarkdownLocalImage({
  rawSrc,
  alt,
  title,
  resolveImageSrc,
}: MarkdownLocalImageProps) {
  const [state, setState] = useState<LocalImageState>({ status: "loading" });

  useEffect(() => {
    let cancelled = false;
    setState({ status: "loading" });
    Promise.resolve()
      .then(() => resolveImageSrc(rawSrc))
      .then((resolved) => {
        if (cancelled) return;
        const candidate = typeof resolved === "string" ? resolved.trim() : "";
        if (candidate && isDirectRenderableImageSrc(candidate)) {
          setState({ status: "ready", resolvedSrc: candidate });
        } else {
          setState({ status: "error" });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setState({ status: "error" });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [rawSrc, resolveImageSrc]);

  if (state.status === "ready") {
    return (
      <img
        className="md-image"
        src={state.resolvedSrc}
        alt={alt}
        title={title || undefined}
        loading="lazy"
        onError={() => setState({ status: "error" })}
      />
    );
  }

  const label = alt || rawSrc;
  if (state.status === "loading") {
    return (
      <span
        className="md-image-fallback md-image-loading"
        data-testid="md-image-loading"
        data-raw-src={rawSrc}
        role="status"
        aria-label={alt ? `正在加载图片：${alt}` : "正在加载图片"}
      >
        <ImageIcon
          size={13}
          className="md-image-fallback-icon"
          aria-hidden="true"
        />
        <span className="md-image-fallback-label">{label}</span>
      </span>
    );
  }

  return (
    <span
      className="md-image-fallback"
      data-testid="md-image-fallback"
      data-raw-src={rawSrc}
      role="img"
      aria-label={label}
      title={title ?? rawSrc}
    >
      <ImageOff
        size={13}
        className="md-image-fallback-icon"
        aria-hidden="true"
      />
      <span className="md-image-fallback-label">{label}</span>
    </span>
  );
}

interface InlineCodeProps extends ComponentPropsWithoutRef<"code"> {
  onOpenFile?: (target: ParsedFileReference) => void;
}

function InlineCode({
  className,
  children,
  onOpenFile,
  ...props
}: InlineCodeProps) {
  const insideLink = useContext(InsideLinkContext);
  const text = extractText(children);
  const isBlock =
    Boolean(className && /\blanguage-/.test(className)) ||
    text.includes("\n");

  if (!isBlock && !insideLink && onOpenFile) {
    const parsed = parseInlineCodeFileRef(text);
    if (parsed) {
      return (
        <button
          type="button"
          className={`md-inline-code md-inline-code-link mono ${className ?? ""}`.trim()}
          title={formatFileRefTooltip(parsed)}
          data-file-ref={parsed.rawPath}
          data-selectable="true"
          onClick={(e) => {
            const sel =
              typeof window !== "undefined" ? window.getSelection() : null;
            if (sel && !sel.isCollapsed && sel.toString().trim().length > 0) {
              return;
            }
            e.preventDefault();
            onOpenFile(parsed);
          }}
        >
          {children}
        </button>
      );
    }
  }

  return (
    <code
      className={`md-inline-code mono ${className ?? ""}`.trim()}
      {...props}
    >
      {children}
    </code>
  );
}

export interface MarkdownBodyProps {
  content: string;
  onOpenFile?: (target: ParsedFileReference) => void;
  resolveImageSrc?: (rawSrc: string) => Promise<string | null>;
  streaming?: boolean;
  compact?: boolean;
  inline?: boolean;
  lang?: "zh" | "en";
}

function findScopedElementById(
  root: ParentNode | null,
  targetId: string,
): HTMLElement | null {
  if (!root || !targetId) return null;
  for (const el of root.querySelectorAll<HTMLElement>("[id]")) {
    if (el.id === targetId) return el;
  }
  return null;
}

function MarkdownInlineParagraph({
  children,
}: ComponentPropsWithoutRef<"p"> & ExtraProps) {
  return <>{children}</>;
}

function MarkdownPre({
  children,
}: ComponentPropsWithoutRef<"pre"> & ExtraProps) {
  if (isValidElement<{ className?: string; children?: ReactNode }>(children)) {
    const className = children.props.className ?? "";
    const match = /(?:^|\s)language-([^\s]+)/i.exec(className);
    const language = match?.[1] ?? "";
    const rawCode = extractText(children.props.children);
    if (language.toLowerCase() === "mermaid") {
      return <MarkdownMermaidBlock code={rawCode} />;
    }
    return <CodeBlock language={language} code={rawCode} />;
  }
  return <CodeBlock language="" code={extractText(children)} />;
}

function MarkdownCode({
  className,
  children,
  node: _node,
  ...props
}: ComponentPropsWithoutRef<"code"> & ExtraProps) {
  const { onOpenFile } = useContext(MarkdownCallbacksContext);
  return (
    <InlineCode className={className} onOpenFile={onOpenFile} {...props}>
      {children}
    </InlineCode>
  );
}

function MarkdownBlockquote({
  children,
}: ComponentPropsWithoutRef<"blockquote"> & ExtraProps) {
  const alert = parseAlertBlockquote(children);
  if (alert) {
    const meta = ALERT_META[alert.kind];
    return (
      <aside
        className={`md-callout md-callout-${alert.kind}`}
        data-testid={`md-callout-${alert.kind}`}
        data-callout-kind={alert.kind}
        aria-label={meta.label}
      >
        <div className="md-callout-title">
          {renderAlertIcon(alert.kind)}
          <span>{meta.label}</span>
        </div>
        {alert.body.length > 0 && (
          <div className="md-callout-body">{alert.body}</div>
        )}
      </aside>
    );
  }
  return <blockquote>{children}</blockquote>;
}

function MarkdownTable({
  children,
}: ComponentPropsWithoutRef<"table"> & ExtraProps) {
  return (
    <div className="md-table-wrap">
      <table>{children}</table>
    </div>
  );
}

function MarkdownAnchor({
  href,
  children,
  className,
  title,
  onClick,
  target: _target,
  rel: _rel,
  node: _node,
  ...props
}: ComponentPropsWithoutRef<"a"> & ExtraProps) {
  const { onOpenFile } = useContext(MarkdownCallbacksContext);
  const parsed = onOpenFile && href ? parseFileReferenceHref(href) : null;
  if (parsed && onOpenFile) {
    return (
      <a
        href={href}
        className={`md-file-link ${className ?? ""}`.trim()}
        title={title ?? formatFileRefTooltip(parsed)}
        data-file-ref={parsed.rawPath}
        onClick={(e) => {
          e.preventDefault();
          onClick?.(e);
          onOpenFile(parsed);
        }}
        {...props}
      >
        <InsideLinkContext.Provider value={true}>
          {children}
        </InsideLinkContext.Provider>
      </a>
    );
  }
  const isHashAnchor = Boolean(href && href.startsWith("#"));
  return (
    <a
      href={href}
      className={className}
      title={title}
      target={isHashAnchor ? undefined : "_blank"}
      rel={isHashAnchor ? undefined : "noreferrer noopener"}
      onClick={(e) => {
        onClick?.(e);
        if (!isHashAnchor || !href || e.defaultPrevented) return;
        const rawId = href.slice(1);
        if (!rawId) return;
        let decodedId = rawId;
        try {
          decodedId = decodeURIComponent(rawId);
        } catch {
          decodedId = rawId;
        }
        const scope = e.currentTarget.closest(".md-body");
        const target =
          findScopedElementById(scope, decodedId) ??
          findScopedElementById(scope, rawId) ??
          findScopedElementById(scope, slugifyHeading(decodedId)) ??
          (typeof document !== "undefined"
            ? (document.getElementById(decodedId) ??
              document.getElementById(rawId))
            : null);
        if (target) {
          e.preventDefault();
          target.scrollIntoView({ behavior: "smooth", block: "start" });
        }
      }}
      {...props}
    >
      <InsideLinkContext.Provider value={true}>
        {children}
      </InsideLinkContext.Provider>
    </a>
  );
}

function MarkdownImage({
  src,
  alt,
  title,
}: ComponentPropsWithoutRef<"img"> & ExtraProps) {
  const { resolveImageSrc } = useContext(MarkdownCallbacksContext);
  const rawSrc = typeof src === "string" ? src.trim() : "";
  const safeAlt = alt ?? "";
  if (!rawSrc) {
    if (!safeAlt) return null;
    return (
      <span
        className="md-image-fallback"
        data-testid="md-image-fallback"
        role="img"
        aria-label={safeAlt}
        title={title || undefined}
      >
        <ImageOff
          size={13}
          className="md-image-fallback-icon"
          aria-hidden="true"
        />
        <span className="md-image-fallback-label">{safeAlt}</span>
      </span>
    );
  }
  if (isDirectRenderableImageSrc(rawSrc)) {
    return (
      <img
        className="md-image"
        src={rawSrc}
        alt={safeAlt}
        title={title || undefined}
        loading="lazy"
      />
    );
  }
  if (isLocalImageSrc(rawSrc) && resolveImageSrc) {
    return (
      <MarkdownLocalImage
        rawSrc={rawSrc}
        alt={safeAlt}
        title={title}
        resolveImageSrc={resolveImageSrc}
      />
    );
  }
  const fallbackLabel = safeAlt || rawSrc;
  return (
    <span
      className="md-image-fallback"
      data-testid="md-image-fallback"
      data-raw-src={rawSrc}
      role="img"
      aria-label={fallbackLabel}
      title={title ?? rawSrc}
    >
      <ImageOff
        size={13}
        className="md-image-fallback-icon"
        aria-hidden="true"
      />
      <span className="md-image-fallback-label">{fallbackLabel}</span>
    </span>
  );
}

/**
 * Module-level component maps ensure React never sees a changing component
 * identity when callback props (`onOpenFile`, `resolveImageSrc`) change, so
 * stateful subtrees like `<MermaidDiagram>` (and its lightbox) and `<CodeBlock>`
 * update in place instead of unmounting and flickering.
 */
const MARKDOWN_COMPONENTS_BLOCK: Components = {
  pre: MarkdownPre,
  code: MarkdownCode,
  blockquote: MarkdownBlockquote,
  table: MarkdownTable,
  a: MarkdownAnchor,
  img: MarkdownImage,
};

const MARKDOWN_COMPONENTS_INLINE: Components = {
  ...MARKDOWN_COMPONENTS_BLOCK,
  p: MarkdownInlineParagraph,
};

/**
 * Escape leading CommonMark block-trigger prefixes on each line so `inline={true}`
 * Markdown (e.g. heading titles like `## 1. **核心** \`code\` $x^2$` or inline
 * text fragments around composer pills) always renders phrasing content instead
 * of `<ol>`, `<ul>`, `<blockquote>`, `<h1-h6>`, `<hr>`, or `<pre>`.
 */
function escapeInlineBlockPrefixes(markdown: string): string {
  if (!markdown) return markdown;
  return markdown
    .split("\n")
    .map((rawLine) => {
      const hasCr = rawLine.endsWith("\r");
      const cr = hasCr ? "\r" : "";
      let line = hasCr ? rawLine.slice(0, -1) : rawLine;

      // Collapse 4+ leading spaces or leading tabs so CommonMark cannot turn
      // the line into an indented `<pre><code>` block.
      if (/^(?: {4,}|\t)/.test(line)) {
        line = ` ${line.replace(/^[ \t]+/, "")}`;
      }

      // Blockquote: `> ...`
      if (/^ {0,3}>/.test(line)) {
        return `${line.replace(/^( {0,3})>/, "$1\\>")}${cr}`;
      }
      // ATX heading: `# ...` .. `###### ...`
      if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(line)) {
        return `${line.replace(/^( {0,3})#/, "$1\\#")}${cr}`;
      }
      // Thematic break: `---`, `***`, `___`, `- - -`, etc. (does not match `**bold**` or `***bold***`)
      if (/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line)) {
        return `${line.replace(/^( {0,3})([-*_])/, "$1\\$2")}${cr}`;
      }
      // Setext heading underline: `===`
      if (/^ {0,3}=+[ \t]*$/.test(line)) {
        return `${line.replace(/^( {0,3})=/, "$1\\=")}${cr}`;
      }
      // Ordered list marker: `1. ` / `2) ` (and bare `1.` / `2)`)
      if (/^ {0,3}\d{1,9}[.)](?:[ \t]|$)/.test(line)) {
        return `${line.replace(/^( {0,3}\d{1,9})([.)])/, "$1\\$2")}${cr}`;
      }
      // Unordered list marker: `- `, `+ `, `* ` (does not match `*em*` or `**strong**`)
      if (/^ {0,3}[-+*](?:[ \t]|$)/.test(line)) {
        return `${line.replace(/^( {0,3})([-+*])/, "$1\\$2")}${cr}`;
      }
      // Tilde code fence (`~~~`+, preserving `~~strike~~`)
      if (/^ {0,3}~{3,}/.test(line)) {
        return `${line.replace(/^( {0,3})~/, "$1\\~")}${cr}`;
      }
      // Unclosed backtick code fence (` ```lang `, preserving inline ```` ```code``` ````)
      if (/^ {0,3}`{3,}[^`]*$/.test(line)) {
        return `${line.replace(/^( {0,3})`/, "$1\\`")}${cr}`;
      }
      return rawLine;
    })
    .join("\n");
}

export function MarkdownBody({
  content,
  onOpenFile,
  resolveImageSrc,
  streaming = false,
  compact = false,
  inline = false,
  lang,
}: MarkdownBodyProps) {
  const allowFileHref = Boolean(onOpenFile);
  const allowLocalImageSrc = Boolean(resolveImageSrc);
  const components = inline
    ? MARKDOWN_COMPONENTS_INLINE
    : MARKDOWN_COMPONENTS_BLOCK;
  const callbacks = useMemo<MarkdownCallbacksContextValue>(
    () => ({ onOpenFile, resolveImageSrc }),
    [onOpenFile, resolveImageSrc],
  );
  const urlTransform = useMemo(
    () =>
      createMarkdownUrlTransform({
        allowFileHref,
        allowLocalImageSrc,
      }),
    [allowFileHref, allowLocalImageSrc],
  );
  const processedContent = useMemo(() => {
    const normalized = normalizeLatexDelimiters(content);
    const completed = streaming
      ? completeStreamingMarkdown(normalized)
      : normalized;
    return inline ? escapeInlineBlockPrefixes(completed) : completed;
  }, [content, streaming, inline]);
  const resolvedLang = useMemo(
    () => (inline ? undefined : (lang ?? detectPrimaryTextLang(content))),
    [content, inline, lang],
  );
  const remarkPlugins = compact
    ? REMARK_PLUGINS_COMPACT
    : REMARK_PLUGINS_DEFAULT;

  const markdownTree = useMemo(
    () => (
      <Markdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={REHYPE_PLUGINS}
        urlTransform={urlTransform}
        components={components}
      >
        {processedContent}
      </Markdown>
    ),
    [remarkPlugins, urlTransform, components, processedContent],
  );

  const rendered = (
    <MarkdownCallbacksContext.Provider value={callbacks}>
      <MarkdownStreamingContext.Provider value={Boolean(streaming)}>
        {markdownTree}
      </MarkdownStreamingContext.Provider>
    </MarkdownCallbacksContext.Provider>
  );

  if (inline) {
    return (
      <span className="md-body md-body-compact md-body-inline">
        {rendered}
      </span>
    );
  }

  return (
    <div
      className={compact ? "md-body md-body-compact" : "md-body"}
      lang={resolvedLang}
    >
      {rendered}
    </div>
  );
}
