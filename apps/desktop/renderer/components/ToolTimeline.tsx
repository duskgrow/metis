import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Loader2,
  Wrench,
} from "lucide-react";
import { writeClipboardText } from "../bridge/snapshot-utils";
import type { ReadingDensity, ToolCallItem } from "../bridge/types";

interface ToolTimelineProps {
  tools: ToolCallItem[];
  density: ReadingDensity;
  inlineExpanded?: boolean;
}

function formatDuration(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.max(0, Math.round(ms))}ms`;
}

function isLongToolText(text: string): boolean {
  if (text.length > 800) return true;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      lines += 1;
      if (lines > 12) return true;
    }
  }
  return false;
}

function ToolStatusIcon({ status }: { status: ToolCallItem["status"] }) {
  if (status === "running") {
    return (
      <Loader2
        size={12}
        className="spin-icon"
        style={{ color: "var(--metis-status-working)", flexShrink: 0 }}
      />
    );
  }
  if (status === "error") {
    return (
      <AlertCircle
        size={12}
        style={{ color: "var(--metis-status-danger)", flexShrink: 0 }}
      />
    );
  }
  return (
    <CheckCircle2
      size={12}
      style={{ color: "var(--metis-status-online)", flexShrink: 0 }}
    />
  );
}

function ToolIoBlock({ label, text }: { label: string; text: string }) {
  const [copied, setCopied] = useState(false);
  const [expandedAll, setExpandedAll] = useState(false);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const long = isLongToolText(text);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== undefined)
        window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const handleCopy = () => {
    void writeClipboardText(text);
    setCopied(true);
    if (copyTimerRef.current !== undefined)
      window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = undefined;
    }, 1600);
  };

  return (
    <div className="tool-io-block">
      <div className="tool-io-head">
        <span className="tool-io-label">{label}</span>
        <span className="tool-io-actions">
          {long && (
            <button
              type="button"
              className="tool-io-action-btn"
              onClick={() => setExpandedAll((v) => !v)}
            >
              {expandedAll ? "收起限高" : "展开全部"}
            </button>
          )}
          <button
            type="button"
            className={`tool-io-action-btn ${copied ? "copied" : ""}`.trim()}
            onClick={handleCopy}
            aria-label={`复制 ${label}`}
            title={`复制 ${label}`}
          >
            {copied ? <Check size={11} /> : <Copy size={11} />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        </span>
      </div>
      <pre className={`tool-io-pre ${expandedAll ? "expanded" : ""}`.trim()}>
        {text}
      </pre>
    </div>
  );
}

export function ToolTimeline({
  tools,
  density,
  inlineExpanded = false,
}: ToolTimelineProps) {
  const [compactOpen, setCompactOpen] = useState(false);
  const [manualOpen, setManualOpen] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setCompactOpen(false);
    setManualOpen({});
  }, [density]);

  if (tools.length === 0) return null;

  const totalMs = tools.reduce((sum, item) => sum + item.durationMs, 0);
  const hasRunning = tools.some((item) => item.status === "running");
  const activeTool = hasRunning
    ? [...tools].reverse().find((item) => item.status === "running")
    : undefined;
  const hasError = tools.some((item) => item.status === "error");
  const aggregateStatus: ToolCallItem["status"] = hasRunning
    ? "running"
    : hasError
      ? "error"
      : "done";

  const baseDefaultExpanded = inlineExpanded ? false : density === "detailed";

  const toggleRow = (id: string, currentExpanded: boolean) => {
    setManualOpen((prev) => ({ ...prev, [id]: !currentExpanded }));
  };

  if (density === "compact" && !compactOpen && !inlineExpanded) {
    return (
      <div className="tool-timeline" data-testid="tool-timeline">
        <button
          type="button"
          className="tool-compact-pill mono"
          onClick={() => setCompactOpen(true)}
          aria-expanded={false}
          title="展开调用记录"
        >
          <ToolStatusIcon status={aggregateStatus} />
          <Wrench size={11} />
          <span>{activeTool ? activeTool.name : `${tools.length} 次调用`}</span>
          {!hasRunning && totalMs > 0 && (
            <span className="tnum" style={{ color: "var(--metis-text-muted)" }}>
              {formatDuration(totalMs)}
            </span>
          )}
          <ChevronRight size={12} />
        </button>
      </div>
    );
  }

  return (
    <div
      className={`tool-timeline ${inlineExpanded ? "inline" : ""}`.trim()}
      data-testid="tool-timeline"
    >
      {density === "compact" && !inlineExpanded && (
        <button
          type="button"
          className="tool-compact-pill mono"
          onClick={() => setCompactOpen(false)}
          aria-expanded={true}
          title="收起调用记录"
        >
          <ToolStatusIcon status={aggregateStatus} />
          <span>收起</span>
          <ChevronDown size={12} />
        </button>
      )}

      {tools.map((tool) => {
        const hasDetail = Boolean(tool.inputPreview || tool.outputPreview);
        const defaultExpanded =
          tool.status === "error" ? hasDetail : baseDefaultExpanded;
        const isExpanded = hasDetail
          ? (manualOpen[tool.id] ?? defaultExpanded)
          : false;
        return (
          <div
            key={tool.id}
            className={`tool-row-card ${isExpanded ? "open" : ""}`.trim()}
            data-status={tool.status}
          >
            <button
              type="button"
              className="tool-row-btn mono"
              onClick={() => {
                if (hasDetail) toggleRow(tool.id, isExpanded);
              }}
              aria-expanded={hasDetail ? isExpanded : undefined}
              disabled={!hasDetail}
            >
              <span className="tool-row-main">
                <ToolStatusIcon status={tool.status} />
                <span
                  style={{
                    color: "var(--metis-text-primary)",
                    fontWeight: 500,
                  }}
                >
                  {tool.name}
                </span>
                <span className="tool-row-summary">{tool.summary}</span>
              </span>
              <span className="tool-row-meta tnum">
                {tool.status === "error" && (
                  <span className="tool-exit-pill mono tnum">
                    {tool.exitCode !== undefined
                      ? `exit ${tool.exitCode}`
                      : "ERR"}
                  </span>
                )}
                <span>{formatDuration(tool.durationMs)}</span>
                {hasDetail &&
                  (isExpanded ? (
                    <ChevronDown size={12} />
                  ) : (
                    <ChevronRight size={12} />
                  ))}
              </span>
            </button>

            {hasDetail && isExpanded && (
              <div className="tool-row-detail mono">
                {tool.inputPreview && (
                  <ToolIoBlock label="Input" text={tool.inputPreview} />
                )}
                {tool.outputPreview && (
                  <ToolIoBlock label="Output" text={tool.outputPreview} />
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
