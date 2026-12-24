import { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle } from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import type { ParsedFileReference } from "../bridge/path-utils";
import {
  formatToolDisplayName,
  isRedundantToolDisplaySubtitle,
} from "../bridge/tool-display-utils";
import type {
  MessageItem,
  ReadingDensity,
  SessionItem,
  ToolCallItem,
} from "../bridge/types";
import { CollapsibleSpineBlock } from "./CollapsibleSpineBlock";
import {
  ExplorationRollupRow,
  ToolCallCardDispatcher,
  formatToolDuration,
  groupToolTimelineEntries,
  matchSubagentChildForTool,
  shouldAutoExpandStreamingTool,
  type FoldSignal,
} from "./ToolCallCards";

export {
  extractFirstFileRefFromText,
  extractPrimaryToolFileRef,
  isSubagentToolName,
  matchSubagentChildForTool,
  shouldAutoExpandStreamingTool,
  tokenizeToolIoFileRefs,
  type FoldSignal,
  type MatchedSubagentTarget,
  type ToolIoTextSegment,
} from "./ToolCallCards";

interface ToolTimelineProps {
  tools: ToolCallItem[];
  density: ReadingDensity;
  inlineExpanded?: boolean;
  foldSignal?: FoldSignal;
  messagesBySession?: Readonly<Record<string, readonly MessageItem[]>>;
  onSelectSession?: (sessionId: string) => void;
  onEnsureSubagentLoaded?: (childSessionId: string) => void;
  onOpenFile?: (target: ParsedFileReference) => void;
}

export function ToolTimeline({
  tools,
  density,
  inlineExpanded = false,
  foldSignal,
  messagesBySession,
  onSelectSession,
  onEnsureSubagentLoaded,
  onOpenFile,
}: ToolTimelineProps) {
  const { bridge, snapshot } = useMetisBridge();
  const [compactOpen, setCompactOpen] = useState(false);
  const [manualOpen, setManualOpen] = useState<Record<string, boolean>>({});
  const [rollupOpen, setRollupOpen] = useState<Record<string, boolean>>({});

  useEffect(() => {
    setCompactOpen(false);
    setManualOpen({});
    setRollupOpen({});
  }, [density]);

  const activeParentSession = useMemo(() => {
    if (!snapshot?.activeSessionId) return null;
    return (
      snapshot.sessions.find((s) => s.id === snapshot.activeSessionId) ?? null
    );
  }, [snapshot?.activeSessionId, snapshot?.sessions]);

  const groupedEntries = useMemo(
    () =>
      groupToolTimelineEntries(tools, (tool) =>
        snapshot
          ? matchSubagentChildForTool(
              tool,
              activeParentSession,
              snapshot.sessions,
            )
          : null,
      ),
    [tools, snapshot, activeParentSession],
  );

  const groupedEntriesRef = useRef(groupedEntries);
  groupedEntriesRef.current = groupedEntries;
  const lastFoldVersionRef = useRef(0);

  useEffect(() => {
    if (!foldSignal || foldSignal.version <= 0) return;
    if (lastFoldVersionRef.current === foldSignal.version) return;
    lastFoldVersionRef.current = foldSignal.version;
    const entries = groupedEntriesRef.current;
    if (foldSignal.collapsed) {
      setCompactOpen(false);
      const nextManual: Record<string, boolean> = {};
      const nextRollup: Record<string, boolean> = {};
      for (const entry of entries) {
        if (entry.kind === "exploration-rollup") {
          nextRollup[entry.id] = false;
          for (const step of entry.tools) {
            if (step.status !== "error") nextManual[step.id] = false;
          }
        } else if (entry.tool.status !== "error") {
          nextManual[entry.tool.id] = false;
        }
      }
      setManualOpen(nextManual);
      setRollupOpen(nextRollup);
    } else {
      setCompactOpen(true);
      const nextManual: Record<string, boolean> = {};
      const nextRollup: Record<string, boolean> = {};
      for (const entry of entries) {
        if (entry.kind === "exploration-rollup") {
          nextRollup[entry.id] = true;
        } else {
          nextManual[entry.tool.id] = true;
        }
      }
      setManualOpen(nextManual);
      setRollupOpen(nextRollup);
    }
  }, [foldSignal]);

  const sessionById = useMemo(() => {
    const map = new Map<string, SessionItem>();
    for (const s of snapshot?.sessions ?? []) {
      map.set(s.id, s);
    }
    return map;
  }, [snapshot?.sessions]);

  if (tools.length === 0) return null;

  const openSubagent = (childSessionId: string) => {
    if (onSelectSession) onSelectSession(childSessionId);
    else void bridge.selectSession(childSessionId);
  };

  const ensureSubagentLoaded = (childSessionId: string) => {
    if (onEnsureSubagentLoaded) onEnsureSubagentLoaded(childSessionId);
    else void bridge.ensureSessionMessagesLoaded?.(childSessionId);
  };

  const effectiveMessagesBySession =
    messagesBySession ?? snapshot?.messagesBySession;

  const totalMs = tools.reduce((sum, item) => sum + item.durationMs, 0);
  const hasRunning = tools.some((item) => item.status === "running");
  const activeTool = hasRunning
    ? [...tools].reverse().find((item) => item.status === "running")
    : undefined;
  const hasError = tools.some((item) => item.status === "error");

  const baseDefaultExpanded = inlineExpanded ? false : density === "detailed";

  const toggleRow = (id: string, currentExpanded: boolean) => {
    setManualOpen((prev) => ({ ...prev, [id]: !currentExpanded }));
  };

  const toggleRollup = (id: string, currentExpanded: boolean) => {
    setRollupOpen((prev) => ({ ...prev, [id]: !currentExpanded }));
  };

  const activeToolLabel = activeTool
    ? (activeTool.brief?.trim() &&
      !isRedundantToolDisplaySubtitle(activeTool.brief, activeTool)
        ? activeTool.brief.trim()
        : undefined) ||
      (activeTool.viewPayload?.kind === "execute" &&
      activeTool.viewPayload.brief?.trim() &&
      !isRedundantToolDisplaySubtitle(activeTool.viewPayload.brief, activeTool)
        ? activeTool.viewPayload.brief.trim()
        : undefined) ||
      formatToolDisplayName(activeTool)
    : "";
  const compactLabel = activeTool
    ? `正在执行 ${activeToolLabel}`
    : `已执行 ${tools.length} 步`;

  if (density === "compact" && !inlineExpanded) {
    return (
      <CollapsibleSpineBlock
        open={compactOpen}
        onToggle={() => setCompactOpen((v) => !v)}
        allowSticky
        compactFit
        className="tool-timeline"
        bodyClassName="tool-spine-indent tool-timeline-stack"
        testId="tool-timeline"
        renderHeader={({ open: isOpen, stuck, onHeaderClick, inlineChevron }) => (
          <button
            type="button"
            className={`tool-compact-pill ${isOpen ? "open" : ""}`.trim()}
            data-stream-nav-item="true"
            data-stream-disclosure="true"
            onClick={onHeaderClick}
            aria-expanded={isOpen}
            title={
              stuck
                ? "点击回到顶部"
                : isOpen
                  ? "收起调用记录"
                  : "展开调用记录"
            }
          >
            {inlineChevron}
            {hasRunning ? (
              <span className="tool-micro-dot is-running" aria-hidden="true" />
            ) : hasError ? (
              <AlertCircle
                size={12}
                className="tool-status-danger-icon"
                aria-hidden="true"
              />
            ) : null}
            <span>{compactLabel}</span>
            {!hasRunning && totalMs > 0 && (
              <span className="tool-duration mono tnum">
                · {formatToolDuration(totalMs)}
              </span>
            )}
          </button>
        )}
      >
        {groupedEntries.map((entry) => {
          if (entry.kind === "exploration-rollup") {
            const isExpanded = rollupOpen[entry.id] ?? baseDefaultExpanded;
            return (
              <ExplorationRollupRow
                key={entry.id}
                entry={entry}
                isExpanded={isExpanded}
                onToggle={() => toggleRollup(entry.id, isExpanded)}
                stepExpandedMap={manualOpen}
                onToggleStep={toggleRow}
                onOpenFile={onOpenFile}
              />
            );
          }

          const { tool, resolvedKind } = entry;
          const childId =
            entry.matchedSubagent?.id ||
            tool.delegatedChildSessionId?.trim() ||
            tool.subagentSessionId?.trim();
          const matchedSubagentSession =
            entry.matchedSubagent?.session ??
            (childId ? (sessionById.get(childId) ?? null) : null);
          const childIsActive = Boolean(
            entry.intent === "subagent" &&
              childId &&
              matchedSubagentSession &&
              !matchedSubagentSession.archived &&
              (matchedSubagentSession.status === "running" ||
                matchedSubagentSession.status === "approval" ||
                matchedSubagentSession.status === "question"),
          );
          const autoLiveExpanded =
            shouldAutoExpandStreamingTool(tool, resolvedKind) || childIsActive;
          const defaultExpanded =
            tool.status === "error" || autoLiveExpanded
              ? true
              : baseDefaultExpanded;
          const isExpanded = manualOpen[tool.id] ?? defaultExpanded;
          const childMessages = childId
            ? effectiveMessagesBySession?.[childId]
            : undefined;

          return (
            <ToolCallCardDispatcher
              key={tool.id}
              entry={entry}
              isExpanded={isExpanded}
              onToggle={() => toggleRow(tool.id, isExpanded)}
              sessions={snapshot?.sessions}
              matchedSubagentSession={matchedSubagentSession}
              childMessages={childMessages}
              onOpenSubagentSession={openSubagent}
              onEnsureSubagentLoaded={ensureSubagentLoaded}
              onOpenFile={onOpenFile}
            />
          );
        })}
      </CollapsibleSpineBlock>
    );
  }

  const listNodes = groupedEntries.map((entry) => {
    if (entry.kind === "exploration-rollup") {
      const isExpanded = rollupOpen[entry.id] ?? baseDefaultExpanded;
      return (
        <ExplorationRollupRow
          key={entry.id}
          entry={entry}
          isExpanded={isExpanded}
          onToggle={() => toggleRollup(entry.id, isExpanded)}
          stepExpandedMap={manualOpen}
          onToggleStep={toggleRow}
          onOpenFile={onOpenFile}
        />
      );
    }

    const { tool, resolvedKind } = entry;
    const childId =
      entry.matchedSubagent?.id ||
      tool.delegatedChildSessionId?.trim() ||
      tool.subagentSessionId?.trim();
    const matchedSubagentSession =
      entry.matchedSubagent?.session ??
      (childId ? (sessionById.get(childId) ?? null) : null);
    const childIsActive = Boolean(
      entry.intent === "subagent" &&
        childId &&
        matchedSubagentSession &&
        !matchedSubagentSession.archived &&
        (matchedSubagentSession.status === "running" ||
          matchedSubagentSession.status === "approval" ||
          matchedSubagentSession.status === "question"),
    );
    const autoLiveExpanded =
      shouldAutoExpandStreamingTool(tool, resolvedKind) || childIsActive;
    const defaultExpanded =
      tool.status === "error" || autoLiveExpanded ? true : baseDefaultExpanded;
    const isExpanded = manualOpen[tool.id] ?? defaultExpanded;
    const childMessages = childId
      ? effectiveMessagesBySession?.[childId]
      : undefined;

    return (
      <ToolCallCardDispatcher
        key={tool.id}
        entry={entry}
        isExpanded={isExpanded}
        onToggle={() => toggleRow(tool.id, isExpanded)}
        sessions={snapshot?.sessions}
        matchedSubagentSession={matchedSubagentSession}
        childMessages={childMessages}
        onOpenSubagentSession={openSubagent}
        onEnsureSubagentLoaded={ensureSubagentLoaded}
        onOpenFile={onOpenFile}
      />
    );
  });

  return (
    <div
      className={`tool-timeline ${inlineExpanded ? "inline" : ""}`.trim()}
      data-testid="tool-timeline"
    >
      {listNodes}
    </div>
  );
}
