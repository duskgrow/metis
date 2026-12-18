import {
  createContext,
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
  type UrlTransform,
} from "react-markdown";
import remarkGfm from "remark-gfm";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import typescript from "highlight.js/lib/languages/typescript";
import yaml from "highlight.js/lib/languages/yaml";
import { Check, Copy } from "lucide-react";
import {
  parseFileReferenceHref,
  parseInlineCodeFileRef,
  type ParsedFileReference,
} from "../bridge/path-utils";
import { writeClipboardText } from "../bridge/snapshot-utils";
import "../styles/stream.css";

let languagesRegistered = false;

function ensureHighlightLanguages(): void {
  if (languagesRegistered) return;
  hljs.registerLanguage("typescript", typescript);
  hljs.registerLanguage("javascript", javascript);
  hljs.registerLanguage("json", json);
  hljs.registerLanguage("bash", bash);
  hljs.registerLanguage("css", css);
  hljs.registerLanguage("markdown", markdown);
  hljs.registerLanguage("diff", diff);
  hljs.registerLanguage("python", python);
  hljs.registerLanguage("rust", rust);
  hljs.registerLanguage("yaml", yaml);
  languagesRegistered = true;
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
  const copyTimerRef = useRef<number | undefined>(undefined);
  const cleanCode = code.replace(/\n$/, "");

  useEffect(
    () => () => {
      if (copyTimerRef.current !== undefined)
        window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const highlighted = useMemo(() => {
    ensureHighlightLanguages();
    const normalized = language.trim().toLowerCase();
    if (!normalized || !hljs.getLanguage(normalized)) return null;
    try {
      return hljs.highlight(cleanCode, {
        language: normalized,
        ignoreIllegals: true,
      }).value;
    } catch {
      return null;
    }
  }, [cleanCode, language]);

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
    <div className="md-code-block">
      <div className="md-code-header mono">
        <span className="md-code-lang">{language || "text"}</span>
        <button
          type="button"
          className={`md-code-copy ${copied ? "copied" : ""}`.trim()}
          onClick={handleCopy}
          aria-label="复制代码块"
          title="复制代码"
        >
          {copied ? <Check size={12} /> : <Copy size={12} />}
          <span>{copied ? "已复制" : "复制"}</span>
        </button>
      </div>
      <pre className="md-code-pre mono">
        {highlighted !== null ? (
          <code
            className="hljs mono"
            dangerouslySetInnerHTML={{ __html: highlighted }}
          />
        ) : (
          <code className="mono">{cleanCode}</code>
        )}
      </pre>
    </div>
  );
}

const InsideLinkContext = createContext(false);

const BLOCKED_URL_SCHEME_RE = /^(?:javascript|vbscript|data):/i;

function formatFileRefTooltip(parsed: ParsedFileReference): string {
  const lineSuffix =
    parsed.startLine !== undefined
      ? parsed.endLine !== undefined && parsed.endLine !== parsed.startLine
        ? `:${parsed.startLine}-${parsed.endLine}`
        : `:${parsed.startLine}`
      : "";
  return `打开文件 ${parsed.rawPath}${lineSuffix}`;
}

export const markdownUrlTransform: UrlTransform = (url, key) => {
  const trimmed = url.trim();
  if (!trimmed) return "";
  const schemeProbe = trimmed.replace(/[\u0000-\u0020]+/g, "");
  if (BLOCKED_URL_SCHEME_RE.test(schemeProbe)) {
    return "";
  }
  if (key === "href" && parseFileReferenceHref(trimmed)) {
    return trimmed;
  }
  return defaultUrlTransform(url);
};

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
          onClick={(e) => {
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
}

function createMarkdownComponents(
  onOpenFile?: (target: ParsedFileReference) => void,
): Components {
  return {
    pre({ children }) {
      if (
        isValidElement<{ className?: string; children?: ReactNode }>(children)
      ) {
        const className = children.props.className ?? "";
        const match = /language-([\w-]+)/.exec(className);
        const language = match?.[1] ?? "";
        const rawCode = extractText(children.props.children);
        return <CodeBlock language={language} code={rawCode} />;
      }
      return <pre className="md-code-pre mono">{children}</pre>;
    },
    code({ className, children, node: _node, ...props }) {
      return (
        <InlineCode
          className={className}
          onOpenFile={onOpenFile}
          {...props}
        >
          {children}
        </InlineCode>
      );
    },
    table({ children }) {
      return (
        <div className="md-table-wrap">
          <table>{children}</table>
        </div>
      );
    },
    a({
      href,
      children,
      className,
      title,
      onClick,
      target: _target,
      rel: _rel,
      node: _node,
      ...props
    }) {
      const parsed =
        onOpenFile && href ? parseFileReferenceHref(href) : null;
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
          onClick={onClick}
          {...props}
        >
          <InsideLinkContext.Provider value={true}>
            {children}
          </InsideLinkContext.Provider>
        </a>
      );
    },
  };
}

export function MarkdownBody({ content, onOpenFile }: MarkdownBodyProps) {
  const components = useMemo(
    () => createMarkdownComponents(onOpenFile),
    [onOpenFile],
  );
  return (
    <div className="md-body">
      <Markdown
        remarkPlugins={[remarkGfm]}
        urlTransform={onOpenFile ? markdownUrlTransform : defaultUrlTransform}
        components={components}
      >
        {content}
      </Markdown>
    </div>
  );
}
