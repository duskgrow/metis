import { Fragment, useState, type ReactNode } from "react";
import type { HighlightTokenLine } from "./code-surface-port";
import { useHighlightedCodeLines } from "./lezer-highlighter";

export interface CodeSurfaceProps {
  readonly code: string;
  readonly languageOrPath?: string | null;
  readonly startLine?: number;
  readonly showLineNumbers?: boolean;
  readonly maxCollapsedLines?: number;
  readonly streaming?: boolean;
  readonly highlightQuery?: string;
  readonly onOpenFile?: (line?: number) => void;
  readonly className?: string;
  readonly testId?: string;
}

function renderQueryHighlightedText(
  text: string,
  normalizedQuery: string,
  keyPrefix: string,
): ReactNode {
  if (!normalizedQuery) return text;
  const lower = text.toLowerCase();
  let matchIdx = lower.indexOf(normalizedQuery);
  if (matchIdx === -1) return text;

  const nodes: ReactNode[] = [];
  let cursor = 0;
  let partIdx = 0;
  const qLen = normalizedQuery.length;

  while (matchIdx !== -1) {
    if (matchIdx > cursor) {
      nodes.push(
        <Fragment key={`${keyPrefix}-t-${partIdx}`}>
          {text.slice(cursor, matchIdx)}
        </Fragment>,
      );
      partIdx += 1;
    }
    nodes.push(
      <mark key={`${keyPrefix}-m-${partIdx}`} className="metis-code-match">
        {text.slice(matchIdx, matchIdx + qLen)}
      </mark>,
    );
    partIdx += 1;
    cursor = matchIdx + qLen;
    matchIdx = lower.indexOf(normalizedQuery, cursor);
  }

  if (cursor < text.length) {
    nodes.push(
      <Fragment key={`${keyPrefix}-t-${partIdx}`}>
        {text.slice(cursor)}
      </Fragment>,
    );
  }

  return nodes;
}

/**
 * Renders a single `HighlightTokenLine` as safe React nodes (zero
 * `dangerouslySetInnerHTML`). Plain tokens emit bare text without extra wrapper
 * spans to keep DOM node counts lean on large files and diffs.
 */
export function renderHighlightedLineTokens(
  tokens: HighlightTokenLine | undefined,
  fallbackRawLine = "",
  highlightQuery?: string,
): ReactNode {
  const normalizedQuery = highlightQuery ? highlightQuery.trim().toLowerCase() : "";

  if (!tokens) {
    if (!fallbackRawLine) return " ";
    return renderQueryHighlightedText(fallbackRawLine, normalizedQuery, "fb");
  }

  if (tokens.length === 0) {
    return " ";
  }

  if (tokens.length === 1) {
    const only = tokens[0]!;
    const content = renderQueryHighlightedText(only.text, normalizedQuery, "0");
    if (only.cls === "plain") {
      return content;
    }
    return <span className={`metis-syn-${only.cls}`}>{content}</span>;
  }

  return tokens.map((token, idx) => {
    const content = renderQueryHighlightedText(
      token.text,
      normalizedQuery,
      String(idx),
    );
    if (token.cls === "plain") {
      return <Fragment key={idx}>{content}</Fragment>;
    }
    return (
      <span key={idx} className={`metis-syn-${token.cls}`}>
        {content}
      </span>
    );
  });
}

export function CodeSurface({
  code,
  languageOrPath,
  startLine = 1,
  showLineNumbers = false,
  maxCollapsedLines,
  streaming = false,
  highlightQuery,
  onOpenFile,
  className,
  testId = "code-surface",
}: CodeSurfaceProps) {
  const [expanded, setExpanded] = useState(false);
  const { lines, languageLabel } = useHighlightedCodeLines(
    code,
    languageOrPath,
    true,
  );

  const safeStartLine =
    Number.isFinite(startLine) && startLine >= 1 ? Math.floor(startLine) : 1;
  const collapseLimit =
    maxCollapsedLines !== undefined &&
    Number.isFinite(maxCollapsedLines) &&
    maxCollapsedLines > 0
      ? Math.floor(maxCollapsedLines)
      : null;
  const canCollapse = collapseLimit !== null && lines.length > collapseLimit;
  const isCollapsed = canCollapse && !expanded;
  const visibleLines = isCollapsed ? lines.slice(0, collapseLimit) : lines;
  const hiddenCount = canCollapse ? lines.length - collapseLimit : 0;
  const normalizedQuery = highlightQuery?.trim() ?? "";

  const rootClass = [
    "metis-code-surface",
    showLineNumbers ? "with-line-numbers" : "",
    streaming ? "streaming" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={rootClass}
      data-testid={testId}
      data-language={languageLabel ?? undefined}
      data-streaming={streaming ? "true" : undefined}
    >
      <div className="metis-code-surface-lines mono">
        {visibleLines.map((tokenLine, idx) => {
          const lineNo = safeStartLine + idx;
          const isStreamingTail =
            streaming && !isCollapsed && idx === visibleLines.length - 1;
          return (
            <div
              key={lineNo}
              className={`metis-code-surface-row${showLineNumbers ? " with-ln" : ""}${isStreamingTail ? " streaming-active" : ""}`}
              data-line-number={lineNo}
            >
              {showLineNumbers &&
                (onOpenFile ? (
                  <button
                    type="button"
                    className="metis-code-surface-ln clickable tnum"
                    onClick={() => onOpenFile(lineNo)}
                    aria-label={`跳转到第 ${lineNo} 行`}
                    title={`跳转到第 ${lineNo} 行`}
                  >
                    {lineNo}
                  </button>
                ) : (
                  <span
                    className="metis-code-surface-ln tnum"
                    aria-hidden="true"
                  >
                    {lineNo}
                  </span>
                ))}
              <span className="metis-code-surface-text">
                {renderHighlightedLineTokens(tokenLine, "", normalizedQuery)}
              </span>
            </div>
          );
        })}
      </div>
      {canCollapse && (
        <button
          type="button"
          className="metis-code-surface-toggle"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          data-testid="code-surface-collapse-toggle"
        >
          {isCollapsed ? `展开其余 ${hiddenCount} 行` : "收起多余行"}
        </button>
      )}
    </div>
  );
}
