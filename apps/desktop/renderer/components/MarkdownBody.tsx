import {
  isValidElement,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import Markdown, { type Components } from "react-markdown";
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

interface MarkdownBodyProps {
  content: string;
}

const MARKDOWN_COMPONENTS: Components = {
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
  code({ className, children, ...props }) {
    return (
      <code
        className={`md-inline-code mono ${className ?? ""}`.trim()}
        {...props}
      >
        {children}
      </code>
    );
  },
  table({ children }) {
    return (
      <div className="md-table-wrap">
        <table>{children}</table>
      </div>
    );
  },
  a({ href, children, ...props }) {
    return (
      <a href={href} target="_blank" rel="noreferrer noopener" {...props}>
        {children}
      </a>
    );
  },
};

export function MarkdownBody({ content }: MarkdownBodyProps) {
  return (
    <div className="md-body">
      <Markdown remarkPlugins={[remarkGfm]} components={MARKDOWN_COMPONENTS}>
        {content}
      </Markdown>
    </div>
  );
}
