import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Layers,
  Loader2,
  Sparkles,
  Wrench,
} from "lucide-react";
import { formatTokenCount } from "../bridge/dsh-telemetry";
import type { ParsedFileReference } from "../bridge/path-utils";
import type {
  AssistantBlock,
  MessageItem,
  ReadingDensity,
  SystemContextNote,
  ToolCallItem,
} from "../bridge/types";
import { MarkdownBody } from "./MarkdownBody";
import { ToolTimeline } from "./ToolTimeline";

function formatTraceDuration(ms: number): string {
  if (ms >= 1000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.max(0, Math.round(ms))}ms`;
}

function isLongText(text: string): boolean {
  if (text.length > 400) return true;
  let lines = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      lines += 1;
      if (lines > 8) return true;
    }
  }
  return false;
}

function anchorElementAfterCollapse(el: HTMLElement | null): void {
  if (!el) return;
  const scroller = el.closest(".thread-scroll");
  if (!(scroller instanceof HTMLElement)) return;
  const rect = el.getBoundingClientRect();
  const scrollRect = scroller.getBoundingClientRect();
  if (rect.top >= scrollRect.top + 8) return;
  requestAnimationFrame(() => {
    if (!el.isConnected) return;
    const nextRect = el.getBoundingClientRect();
    const nextScrollRect = scroller.getBoundingClientRect();
    if (
      nextRect.top < nextScrollRect.top + 8 ||
      nextRect.top > nextScrollRect.bottom - 32
    ) {
      const targetTop = Math.max(
        0,
        scroller.scrollTop + (nextRect.top - nextScrollRect.top) - 12,
      );
      scroller.scrollTo({ top: targetTop, behavior: "smooth" });
    }
  });
}

function formatCompactContextLabel(note: SystemContextNote): string {
  const sepIdx = note.label.indexOf("·");
  if (sepIdx >= 0) {
    const tail = note.label.slice(sepIdx + 1).trim();
    if (tail) return `上下文 · ${tail}`;
  }
  return note.label;
}

export function SystemContextRow({
  note,
  density,
  compactInline = false,
  defaultOpen,
}: {
  note: SystemContextNote;
  density: ReadingDensity;
  compactInline?: boolean;
  defaultOpen?: boolean;
}) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    setUserOpen(null);
  }, [density]);
  const open = userOpen ?? defaultOpen ?? density === "detailed";
  const long = isLongText(note.detail);
  const handleToggle = () => {
    if (open) anchorElementAfterCollapse(rowRef.current);
    setUserOpen(!open);
  };

  if (compactInline) {
    return (
      <div
        ref={rowRef}
        className={`trace-outline-item sys-ctx-inline ${open ? "open" : ""}`}
        data-testid="system-context-row"
      >
        <button
          type="button"
          className="trace-outline-btn"
          aria-expanded={open}
          onClick={handleToggle}
        >
          <span className="trace-outline-main">
            <Layers size={11} className="sys-ctx-icon" />
            <span className="sys-ctx-label">
              {formatCompactContextLabel(note)}
            </span>
          </span>
          {open ? (
            <ChevronDown size={11} className="trace-outline-chev" />
          ) : (
            <ChevronRight size={11} className="trace-outline-chev" />
          )}
        </button>
        {open && (
          <div className="trace-outline-body">
            <pre className="sys-ctx-detail mono">{note.detail}</pre>
            {long && (
              <button
                type="button"
                className="trace-item-footer"
                onClick={handleToggle}
              >
                <ChevronUp size={12} />
                <span>收起</span>
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  if (density === "compact") {
    return (
      <div
        ref={rowRef}
        className={`sys-ctx-row sys-ctx-card compact ${open ? "open" : ""}`}
        data-testid="system-context-row"
      >
        <button
          type="button"
          className={open ? "sys-ctx-head" : "sys-ctx-pill"}
          aria-expanded={open}
          onClick={handleToggle}
        >
          <span className="sys-ctx-head-left">
            <Layers size={11} className="sys-ctx-icon" />
            <span className="sys-ctx-label">
              {formatCompactContextLabel(note)}
            </span>
          </span>
          {open ? (
            <span className="trace-collapse-affordance">
              <ChevronUp size={11} />
              <span>收起</span>
            </span>
          ) : (
            <ChevronRight size={11} />
          )}
        </button>
        {open && (
          <>
            <pre className="sys-ctx-detail mono">{note.detail}</pre>
            {long && (
              <button
                type="button"
                className="trace-item-footer"
                onClick={handleToggle}
              >
                <ChevronUp size={12} />
                <span>收起</span>
              </button>
            )}
          </>
        )}
      </div>
    );
  }

  return (
    <div
      ref={rowRef}
      className={`sys-ctx-row sys-ctx-card ${open ? "open" : ""}`}
      data-testid="system-context-row"
    >
      <button
        type="button"
        className="sys-ctx-btn sys-ctx-head"
        aria-expanded={open}
        onClick={handleToggle}
      >
        <span className="sys-ctx-head-left">
          <Layers size={12} className="sys-ctx-icon" />
          <span className="sys-ctx-label">{note.label}</span>
        </span>
        {open ? (
          <span className="trace-collapse-affordance">
            <ChevronUp size={12} />
            <span>收起</span>
          </span>
        ) : (
          <ChevronRight size={12} />
        )}
      </button>
      {open && (
        <>
          <pre className="sys-ctx-detail mono">{note.detail}</pre>
          {long && (
            <button
              type="button"
              className="trace-item-footer"
              onClick={handleToggle}
            >
              <ChevronUp size={12} />
              <span>收起</span>
            </button>
          )}
        </>
      )}
    </div>
  );
}

function ReasoningBlockView({
  text,
  reasoningTokens,
  streaming,
  density,
  compactInline = false,
  defaultOpen,
}: {
  text: string;
  reasoningTokens?: number;
  streaming?: boolean;
  density: ReadingDensity;
  compactInline?: boolean;
  defaultOpen?: boolean;
}) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    setUserOpen(null);
  }, [density]);
  const open = userOpen ?? defaultOpen ?? density === "detailed";
  const preview = text.replace(/\s+/g, " ").trim();
  const tokenLabel =
    !streaming && reasoningTokens != null && reasoningTokens > 0
      ? `${formatTokenCount(reasoningTokens)} tok`
      : "";
  const long = isLongText(text);
  const handleToggle = () => {
    if (open) anchorElementAfterCollapse(cardRef.current);
    setUserOpen(!open);
  };

  if (compactInline) {
    return (
      <div
        ref={cardRef}
        className={`trace-outline-item reasoning-inline ${open ? "open" : ""}`}
      >
        <button
          type="button"
          className="trace-outline-btn"
          aria-expanded={open}
          onClick={handleToggle}
        >
          <span className="trace-outline-main">
            {streaming ? (
              <Loader2
                size={11}
                className="spin-icon"
                style={{ color: "var(--metis-status-working)", flexShrink: 0 }}
              />
            ) : (
              <Sparkles size={11} className="reasoning-icon" />
            )}
            <span>{streaming ? "思考中…" : "思考"}</span>
            {tokenLabel && (
              <span className="trace-outline-meta mono tnum">
                · {tokenLabel}
              </span>
            )}
          </span>
          {open ? (
            <ChevronDown size={11} className="trace-outline-chev" />
          ) : (
            <ChevronRight size={11} className="trace-outline-chev" />
          )}
        </button>
        {open && (
          <div className="trace-outline-body">
            <div className="reasoning-body">{text}</div>
            {long && (
              <button
                type="button"
                className="trace-item-footer"
                onClick={handleToggle}
              >
                <ChevronUp size={12} />
                <span>收起</span>
              </button>
            )}
          </div>
        )}
      </div>
    );
  }

  if (density === "compact") {
    return (
      <div
        ref={cardRef}
        className={`reasoning-card compact ${open ? "open" : ""} ${streaming ? "streaming" : ""}`.trim()}
      >
        <button
          type="button"
          className={
            open ? "reasoning-btn reasoning-head-sticky" : "reasoning-pill"
          }
          aria-expanded={open}
          onClick={handleToggle}
        >
          <span className="reasoning-head">
            {streaming ? (
              <Loader2
                size={11}
                className="spin-icon"
                style={{ color: "var(--metis-status-working)", flexShrink: 0 }}
              />
            ) : (
              <Sparkles size={11} className="reasoning-icon" />
            )}
            <span>{streaming ? "思考中…" : "思考"}</span>
            {tokenLabel && <span className="mono tnum">· {tokenLabel}</span>}
          </span>
          {open ? (
            <span className="trace-collapse-affordance">
              <ChevronUp size={11} />
              <span>收起</span>
            </span>
          ) : (
            <ChevronRight size={11} />
          )}
        </button>
        {open && (
          <>
            <div
              className={`reasoning-body-wrap ${long ? "overflow-hint" : ""}`.trim()}
            >
              <div className="reasoning-body">{text}</div>
            </div>
            {long && (
              <button
                type="button"
                className="trace-item-footer"
                onClick={handleToggle}
              >
                <ChevronUp size={12} />
                <span>收起</span>
              </button>
            )}
          </>
        )}
      </div>
    );
  }

  return (
    <div
      ref={cardRef}
      className={`reasoning-card ${open ? "open" : ""} ${streaming ? "streaming" : ""}`.trim()}
    >
      <button
        type="button"
        className="reasoning-btn reasoning-head-sticky"
        aria-expanded={open}
        onClick={handleToggle}
      >
        <span className="reasoning-head">
          {streaming ? (
            <Loader2
              size={12}
              className="spin-icon"
              style={{ color: "var(--metis-status-working)", flexShrink: 0 }}
            />
          ) : (
            <Sparkles size={12} className="reasoning-icon" />
          )}
          <span>{streaming ? "思考中…" : "思考"}</span>
          {!open && preview && (
            <span className="reasoning-preview">
              {preview.slice(0, 72)}
              {preview.length > 72 ? "…" : ""}
            </span>
          )}
        </span>
        <span className="reasoning-meta tnum">
          {tokenLabel && <span className="mono">{tokenLabel}</span>}
          {open ? (
            <span className="trace-collapse-affordance">
              <ChevronUp size={12} />
              <span>收起</span>
            </span>
          ) : (
            <ChevronRight size={12} />
          )}
        </span>
      </button>
      {open && (
        <>
          <div
            className={`reasoning-body-wrap ${long ? "overflow-hint" : ""}`.trim()}
          >
            <div className="reasoning-body">{text}</div>
          </div>
          {long && (
            <button
              type="button"
              className="trace-item-footer"
              onClick={handleToggle}
            >
              <ChevronUp size={12} />
              <span>收起</span>
            </button>
          )}
        </>
      )}
    </div>
  );
}

type TraceBlock = Extract<
  AssistantBlock,
  { kind: "reasoning" | "tools" | "system_context" }
>;

function CompactTraceGroup({
  blocks,
  streaming,
  density,
  open,
  onToggle,
  onOpenFile,
}: {
  blocks: TraceBlock[];
  streaming?: boolean;
  density: ReadingDensity;
  open: boolean;
  onToggle: () => void;
  onOpenFile?: (target: ParsedFileReference) => void;
}) {
  const groupRef = useRef<HTMLDivElement | null>(null);
  let hasReasoning = false;
  let totalReasoningTokens = 0;
  const allTools: ToolCallItem[] = [];
  const contextNotes: SystemContextNote[] = [];
  for (const blk of blocks) {
    if (blk.kind === "reasoning") {
      hasReasoning = true;
      if (blk.reasoningTokens && blk.reasoningTokens > 0)
        totalReasoningTokens += blk.reasoningTokens;
    } else if (blk.kind === "tools") {
      allTools.push(...blk.tools);
    } else {
      contextNotes.push(blk.note);
    }
  }

  const totalMs = allTools.reduce((sum, item) => sum + item.durationMs, 0);
  const runningTool = [...allTools]
    .reverse()
    .find((item) => item.status === "running");
  const hasError = allTools.some((item) => item.status === "error");
  const isRunning = Boolean(streaming || runningTool);

  const summaryParts: string[] = [];
  if (isRunning) {
    if (runningTool) {
      summaryParts.push(runningTool.name);
      if (allTools.length > 1) summaryParts.push(`${allTools.length} 次调用`);
    } else if (hasReasoning) {
      summaryParts.push("思考中…");
      if (allTools.length > 0) summaryParts.push(`${allTools.length} 次调用`);
    } else if (allTools.length > 0) {
      summaryParts.push(`${allTools.length} 次调用`);
    } else {
      summaryParts.push("思考中…");
    }
    if (contextNotes.length > 0)
      summaryParts.push(`${contextNotes.length} 项上下文`);
  } else if (
    !hasReasoning &&
    allTools.length === 0 &&
    contextNotes.length > 0
  ) {
    summaryParts.push(
      contextNotes.length === 1
        ? formatCompactContextLabel(contextNotes[0]!)
        : `${contextNotes.length} 项上下文`,
    );
  } else {
    if (hasReasoning) {
      summaryParts.push(
        totalReasoningTokens > 0
          ? `思考 · ${formatTokenCount(totalReasoningTokens)} tok`
          : "思考",
      );
    }
    if (allTools.length > 0) summaryParts.push(`${allTools.length} 次调用`);
    if (contextNotes.length > 0)
      summaryParts.push(`${contextNotes.length} 项上下文`);
    if (totalMs > 0) summaryParts.push(formatTraceDuration(totalMs));
  }

  const summaryText = summaryParts.join(" · ");
  const leadingIcon = isRunning ? (
    <Loader2
      size={11}
      className="spin-icon"
      style={{ color: "var(--metis-status-working)", flexShrink: 0 }}
    />
  ) : hasError ? (
    <AlertCircle
      size={11}
      style={{ color: "var(--metis-status-danger)", flexShrink: 0 }}
    />
  ) : !hasReasoning && allTools.length === 0 && contextNotes.length > 0 ? (
    <Layers size={11} className="sys-ctx-icon" />
  ) : !hasReasoning && allTools.length > 0 ? (
    <Wrench
      size={11}
      style={{ color: "var(--metis-text-muted)", flexShrink: 0 }}
    />
  ) : (
    <Sparkles size={11} className="reasoning-icon" />
  );

  const handleToggle = () => {
    if (open) anchorElementAfterCollapse(groupRef.current);
    onToggle();
  };

  return (
    <div
      ref={groupRef}
      className={`trace-compact-group ${open ? "open" : ""}`}
      data-testid="compact-trace-group"
    >
      {open ? (
        <button
          type="button"
          className="trace-compact-sticky-head"
          aria-expanded={true}
          onClick={handleToggle}
        >
          <span className="trace-compact-head-left">
            {leadingIcon}
            <span className="trace-compact-summary mono tnum">
              {summaryText}
            </span>
          </span>
          <span className="trace-collapse-affordance">
            <ChevronUp size={11} />
            <span>收起</span>
          </span>
        </button>
      ) : (
        <button
          type="button"
          className="trace-compact-bar"
          aria-expanded={false}
          onClick={handleToggle}
        >
          {leadingIcon}
          <span className="trace-compact-summary mono tnum">{summaryText}</span>
          <ChevronRight size={11} />
        </button>
      )}
      {open && (
        <>
          <div className="trace-compact-body">
            {blocks.map((blk, i) => {
              if (blk.kind === "reasoning") {
                if (blocks.length === 1) {
                  return (
                    <div
                      key={`cr-${i}`}
                      className="reasoning-body trace-single-body"
                    >
                      {blk.text}
                    </div>
                  );
                }
                return (
                  <ReasoningBlockView
                    key={`cr-${i}`}
                    text={blk.text}
                    reasoningTokens={blk.reasoningTokens}
                    streaming={Boolean(streaming && i === blocks.length - 1)}
                    density={density}
                    compactInline
                    defaultOpen={false}
                  />
                );
              }
              if (blk.kind === "system_context") {
                if (blocks.length === 1) {
                  return (
                    <pre
                      key={`cs-${i}`}
                      className="sys-ctx-detail mono trace-single-detail"
                    >
                      {blk.note.detail}
                    </pre>
                  );
                }
                return (
                  <SystemContextRow
                    key={`cs-${i}`}
                    note={blk.note}
                    density={density}
                    compactInline
                    defaultOpen={false}
                  />
                );
              }
              return (
                <ToolTimeline
                  key={`ct-${i}`}
                  tools={blk.tools}
                  density={density}
                  inlineExpanded
                  onOpenFile={onOpenFile}
                />
              );
            })}
          </div>
          <button
            type="button"
            className="trace-collapse-footer"
            onClick={handleToggle}
          >
            <ChevronUp size={12} />
            <span>收起</span>
          </button>
        </>
      )}
    </div>
  );
}

function deriveBlocks(msg: MessageItem): AssistantBlock[] {
  if (msg.blocks && msg.blocks.length > 0) return msg.blocks;
  const out: AssistantBlock[] = [];
  if (msg.thinking) out.push({ kind: "reasoning", text: msg.thinking });
  const tools = msg.toolCalls ?? msg.tools ?? [];
  if (tools.length > 0) out.push({ kind: "tools", tools });
  if (msg.content) out.push({ kind: "text", text: msg.content });
  return out;
}

export function AssistantBlocks({
  msg,
  density,
  onOpenFile,
}: {
  msg: MessageItem;
  density: ReadingDensity;
  onOpenFile?: (target: ParsedFileReference) => void;
}) {
  const [openTraceRuns, setOpenTraceRuns] = useState<Record<number, boolean>>(
    {},
  );
  useEffect(() => {
    setOpenTraceRuns({});
  }, [density]);

  const blocks = deriveBlocks(msg);
  const lastIdx = blocks.length - 1;

  if (density === "compact") {
    const nodes: React.ReactNode[] = [];
    let i = 0;
    while (i < blocks.length) {
      const block = blocks[i]!;
      if (block.kind === "text") {
        nodes.push(
          <MarkdownBody
            key={`m-${i}`}
            content={block.text}
            onOpenFile={onOpenFile}
          />,
        );
        i += 1;
        continue;
      }
      const start = i;
      const run: TraceBlock[] = [];
      while (i < blocks.length && blocks[i]!.kind !== "text") {
        run.push(blocks[i]! as TraceBlock);
        i += 1;
      }
      const endsAtLast = i - 1 === lastIdx;
      nodes.push(
        <CompactTraceGroup
          key={`tg-${start}`}
          blocks={run}
          streaming={Boolean(msg.streaming && endsAtLast)}
          density={density}
          open={Boolean(openTraceRuns[start])}
          onToggle={() =>
            setOpenTraceRuns((prev) => ({ ...prev, [start]: !prev[start] }))
          }
          onOpenFile={onOpenFile}
        />,
      );
    }
    return <>{nodes}</>;
  }

  return (
    <>
      {blocks.map((block, idx) => {
        if (block.kind === "reasoning") {
          return (
            <ReasoningBlockView
              key={`r-${idx}`}
              text={block.text}
              reasoningTokens={block.reasoningTokens}
              streaming={Boolean(msg.streaming && idx === lastIdx)}
              density={density}
            />
          );
        }
        if (block.kind === "tools") {
          return (
            <ToolTimeline
              key={`t-${idx}`}
              tools={block.tools}
              density={density}
              onOpenFile={onOpenFile}
            />
          );
        }
        if (block.kind === "system_context") {
          return (
            <SystemContextRow
              key={`s-${idx}`}
              note={block.note}
              density={density}
            />
          );
        }
        return (
          <MarkdownBody
            key={`m-${idx}`}
            content={block.text}
            onOpenFile={onOpenFile}
          />
        );
      })}
    </>
  );
}
