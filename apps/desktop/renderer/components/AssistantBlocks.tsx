import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ChevronRight,
  Layers,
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
import { ToolTimeline, type FoldSignal } from "./ToolTimeline";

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
    if (tail) return `系统上下文 · ${tail}`;
  }
  return note.label.trim() || "系统上下文";
}

export function SystemContextRow({
  note,
  density,
  compactInline = false,
  defaultOpen,
  foldSignal,
}: {
  note: SystemContextNote;
  density: ReadingDensity;
  compactInline?: boolean;
  defaultOpen?: boolean;
  foldSignal?: FoldSignal;
}) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const lastFoldVersionRef = useRef(0);

  useEffect(() => {
    setUserOpen(null);
  }, [density]);

  useEffect(() => {
    if (!foldSignal || foldSignal.version <= 0) return;
    if (lastFoldVersionRef.current === foldSignal.version) return;
    lastFoldVersionRef.current = foldSignal.version;
    setUserOpen(!foldSignal.collapsed);
  }, [foldSignal]);

  const open = userOpen ?? defaultOpen ?? density === "detailed";
  const handleToggle = () => {
    if (open) anchorElementAfterCollapse(rowRef.current);
    setUserOpen(!open);
  };

  const displayLabel =
    compactInline || density === "compact"
      ? formatCompactContextLabel(note)
      : note.label.trim() || "系统上下文";

  return (
    <div
      ref={rowRef}
      className={`sys-ctx-row ${compactInline ? "sys-ctx-inline" : ""} ${open ? "open" : ""}`.trim()}
      data-testid="system-context-row"
    >
      <button
        type="button"
        className={`sys-ctx-btn ${open ? "sys-ctx-head" : "sys-ctx-pill"}`.trim()}
        data-stream-nav-item="true"
        data-stream-disclosure="true"
        aria-expanded={open}
        onClick={handleToggle}
      >
        <span className="sys-ctx-head-left">
          <ChevronRight
            size={12}
            className={`tool-chevron ${open ? "open" : ""}`}
            aria-hidden="true"
          />
          <Layers size={12} className="sys-ctx-icon" aria-hidden="true" />
          <span className="sys-ctx-label">{displayLabel}</span>
        </span>
      </button>
      {open && (
        <div className="tool-spine-indent sys-ctx-body-indent">
          <pre className="sys-ctx-detail mono">{note.detail}</pre>
        </div>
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
  foldSignal,
  onOpenFile,
}: {
  text: string;
  reasoningTokens?: number;
  streaming?: boolean;
  density: ReadingDensity;
  compactInline?: boolean;
  defaultOpen?: boolean;
  foldSignal?: FoldSignal;
  onOpenFile?: (target: ParsedFileReference) => void;
}) {
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);
  const lastFoldVersionRef = useRef(0);

  useEffect(() => {
    setUserOpen(null);
  }, [density]);

  useEffect(() => {
    if (!foldSignal || foldSignal.version <= 0) return;
    if (lastFoldVersionRef.current === foldSignal.version) return;
    lastFoldVersionRef.current = foldSignal.version;
    setUserOpen(!foldSignal.collapsed);
  }, [foldSignal]);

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

  return (
    <div
      ref={cardRef}
      className={`reasoning-card ${compactInline ? "reasoning-inline" : ""} ${density === "compact" ? "compact" : ""} ${open ? "open" : ""} ${streaming ? "streaming" : ""}`.trim()}
      data-testid="reasoning-block"
    >
      <button
        type="button"
        className={
          open
            ? "reasoning-btn reasoning-head-sticky"
            : density === "compact" && !compactInline
              ? "reasoning-pill"
              : "reasoning-btn"
        }
        data-stream-nav-item="true"
        data-stream-disclosure="true"
        aria-expanded={open}
        onClick={handleToggle}
      >
        <span className="reasoning-head">
          <ChevronRight
            size={12}
            className={`tool-chevron ${open ? "open" : ""}`}
            aria-hidden="true"
          />
          {streaming ? (
            <span className="tool-micro-dot is-running" aria-hidden="true" />
          ) : (
            <Sparkles size={12} className="reasoning-icon" aria-hidden="true" />
          )}
          <span className="reasoning-label">
            {streaming ? "思考中…" : "思考过程"}
          </span>
          {tokenLabel && (
            <span className="reasoning-meta-inline mono tnum">
              · {tokenLabel}
            </span>
          )}
          {!open && !compactInline && density !== "compact" && preview && (
            <span className="reasoning-preview">
              {preview.slice(0, 72)}
              {preview.length > 72 ? "…" : ""}
            </span>
          )}
        </span>
      </button>
      {open && (
        <div
          className={`reasoning-body-wrap ${long ? "overflow-hint" : ""} ${streaming ? "streaming" : ""}`.trim()}
        >
          <div className="reasoning-body">
            <MarkdownBody
              content={text}
              compact
              streaming={Boolean(streaming)}
              onOpenFile={onOpenFile}
            />
          </div>
        </div>
      )}
    </div>
  );
}

type TraceBlock = Extract<
  AssistantBlock,
  { kind: "reasoning" | "tools" | "system_context" }
>;

function traceRunHasError(blocks: readonly TraceBlock[]): boolean {
  for (const blk of blocks) {
    if (
      blk.kind === "tools" &&
      blk.tools.some((item) => item.status === "error")
    ) {
      return true;
    }
  }
  return false;
}

function CompactTraceGroup({
  blocks,
  streaming,
  density,
  open,
  foldSignal,
  onToggle,
  onSelectSession,
  onOpenFile,
}: {
  blocks: TraceBlock[];
  streaming?: boolean;
  density: ReadingDensity;
  open: boolean;
  foldSignal?: FoldSignal;
  onToggle: () => void;
  onSelectSession?: (sessionId: string) => void;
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
      summaryParts.push(`正在执行 ${runningTool.name}`);
      if (allTools.length > 1) summaryParts.push(`${allTools.length} 次调用`);
    } else if (hasReasoning) {
      summaryParts.push("思考中…");
      if (allTools.length > 0) summaryParts.push(`${allTools.length} 次调用`);
    } else if (allTools.length > 0) {
      summaryParts.push(`正在执行 ${allTools.length} 次调用`);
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
        : `系统上下文 · ${contextNotes.length} 项`,
    );
  } else {
    if (hasReasoning) {
      summaryParts.push(
        totalReasoningTokens > 0
          ? `思考过程 · ${formatTokenCount(totalReasoningTokens)} tok`
          : "思考过程",
      );
    }
    if (allTools.length > 0) {
      summaryParts.push(
        hasReasoning
          ? `${allTools.length} 次调用`
          : `已执行 ${allTools.length} 次调用`,
      );
    }
    if (contextNotes.length > 0)
      summaryParts.push(`${contextNotes.length} 项上下文`);
    if (totalMs > 0) summaryParts.push(formatTraceDuration(totalMs));
  }

  const summaryText = summaryParts.join(" · ");
  const leadingIcon = isRunning ? (
    <span className="tool-micro-dot is-running" aria-hidden="true" />
  ) : hasError ? (
    <AlertCircle
      size={12}
      className="tool-status-danger-icon"
      aria-hidden="true"
    />
  ) : !hasReasoning && allTools.length === 0 && contextNotes.length > 0 ? (
    <Layers size={12} className="sys-ctx-icon" aria-hidden="true" />
  ) : !hasReasoning && allTools.length > 0 ? (
    <Wrench size={12} className="tool-kind-icon" aria-hidden="true" />
  ) : (
    <Sparkles size={12} className="reasoning-icon" aria-hidden="true" />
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
      <button
        type="button"
        className={open ? "trace-compact-sticky-head" : "trace-compact-bar"}
        data-stream-nav-item="true"
        data-stream-disclosure="true"
        aria-expanded={open}
        onClick={handleToggle}
      >
        <span className="trace-compact-head-left">
          <ChevronRight
            size={12}
            className={`tool-chevron ${open ? "open" : ""}`}
            aria-hidden="true"
          />
          {leadingIcon}
          <span className="trace-compact-summary tnum">{summaryText}</span>
        </span>
      </button>
      {open && (
        <div className="trace-compact-body">
          {blocks.map((blk, i) => {
            if (blk.kind === "reasoning") {
              if (blocks.length === 1) {
                return (
                  <div
                    key={`cr-${i}`}
                    className="reasoning-body trace-single-body"
                  >
                    <MarkdownBody
                      content={blk.text}
                      compact
                      streaming={Boolean(streaming)}
                      onOpenFile={onOpenFile}
                    />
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
                  foldSignal={foldSignal}
                  onOpenFile={onOpenFile}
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
                  foldSignal={foldSignal}
                />
              );
            }
            return (
              <ToolTimeline
                key={`ct-${i}`}
                tools={blk.tools}
                density={density}
                inlineExpanded
                foldSignal={foldSignal}
                onSelectSession={onSelectSession}
                onOpenFile={onOpenFile}
              />
            );
          })}
        </div>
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
  foldSignal,
  onSelectSession,
  onOpenFile,
}: {
  msg: MessageItem;
  density: ReadingDensity;
  foldSignal?: FoldSignal;
  onSelectSession?: (sessionId: string) => void;
  onOpenFile?: (target: ParsedFileReference) => void;
}) {
  const [openTraceRuns, setOpenTraceRuns] = useState<Record<number, boolean>>(
    {},
  );
  const lastFoldVersionRef = useRef(0);
  const blocks = deriveBlocks(msg);
  const blocksRef = useRef(blocks);
  blocksRef.current = blocks;

  useEffect(() => {
    setOpenTraceRuns({});
  }, [density]);

  useEffect(() => {
    if (!foldSignal || foldSignal.version <= 0) return;
    if (lastFoldVersionRef.current === foldSignal.version) return;
    lastFoldVersionRef.current = foldSignal.version;
    const currentBlocks = blocksRef.current;
    const nextRuns: Record<number, boolean> = {};
    let i = 0;
    while (i < currentBlocks.length) {
      if (currentBlocks[i]!.kind === "text") {
        i += 1;
        continue;
      }
      const start = i;
      const run: TraceBlock[] = [];
      while (i < currentBlocks.length && currentBlocks[i]!.kind !== "text") {
        run.push(currentBlocks[i]! as TraceBlock);
        i += 1;
      }
      if (foldSignal.collapsed) {
        if (!traceRunHasError(run)) {
          nextRuns[start] = false;
        }
      } else {
        nextRuns[start] = true;
      }
    }
    setOpenTraceRuns(nextRuns);
  }, [foldSignal]);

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
            streaming={Boolean(msg.streaming)}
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
          foldSignal={foldSignal}
          onToggle={() =>
            setOpenTraceRuns((prev) => ({ ...prev, [start]: !prev[start] }))
          }
          onSelectSession={onSelectSession}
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
              foldSignal={foldSignal}
              onOpenFile={onOpenFile}
            />
          );
        }
        if (block.kind === "tools") {
          return (
            <ToolTimeline
              key={`t-${idx}`}
              tools={block.tools}
              density={density}
              foldSignal={foldSignal}
              onSelectSession={onSelectSession}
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
              foldSignal={foldSignal}
            />
          );
        }
        return (
          <MarkdownBody
            key={`m-${idx}`}
            content={block.text}
            streaming={Boolean(msg.streaming)}
            onOpenFile={onOpenFile}
          />
        );
      })}
    </>
  );
}
