import { useEffect, useRef, useState } from "react";
import {
  Archive,
  ChevronDown,
  ChevronRight,
  GitFork,
  MoreHorizontal,
  PenLine,
  RotateCcw,
} from "lucide-react";
import {
  deriveDesktopSubagentPresentation,
  type DesktopSubagentPresentation,
} from "../bridge/subagent-presentation";
import type { SessionGroupBy, SessionItem } from "../bridge/types";
import {
  formatSubagentDuration,
  formatSubagentSummaryTooltip,
  getSubagentDisplayTitle,
  getSubagentModeHint,
  isSubagentSession,
  type SubagentSummary,
} from "./sidebar-subagent-utils";

export interface RowDragHandlers {
  onStart: (session: SessionItem, e: React.DragEvent<HTMLDivElement>) => void;
  onOver: (session: SessionItem, e: React.DragEvent<HTMLDivElement>) => void;
  onLeave: (sessionId: string) => void;
  onDrop: (session: SessionItem, e: React.DragEvent<HTMLDivElement>) => void;
  onEnd: () => void;
}

interface SidebarRowProps {
  session: SessionItem;
  active: boolean;
  isCursor?: boolean;
  isPrimaryFocus?: boolean;
  isPeeking?: boolean;
  groupBy: SessionGroupBy;
  inWorktreeSubnode?: boolean;
  subagentSummary?: SubagentSummary;
  subagentExpanded?: boolean;
  onToggleSubagents?: (sessionId: string) => void;
  subagentDepth?: number;
  isSubagentError?: boolean;
  isRenaming: boolean;
  draggable: boolean;
  isDragOver: boolean;
  onSelect: (id: string) => void;
  onFocusRow?: (id: string) => void;
  onRequestArchive: (session: SessionItem) => void;
  onRestore: (session: SessionItem) => void;
  onFork?: (session: SessionItem) => void;
  liveNowMs?: number;
  onStartRename: (id: string) => void;
  onCommitRename: (id: string, title: string) => void;
  onCancelRename: () => void;
  onOpenContextMenu: (session: SessionItem, x: number, y: number) => void;
  onShowPeek: (
    session: SessionItem,
    rect: DOMRect,
    source: "hover" | "keyboard",
  ) => void;
  onHidePeek: (sessionId: string, onlySource?: "hover" | "keyboard") => void;
  onToggleSpacePeek?: (session: SessionItem, rect: DOMRect) => void;
  drag: RowDragHandlers;
}

function renderRightMetric(session: SessionItem) {
  if (session.status === "approval")
    return <span className="session-metric mono metric-approval">待审批</span>;
  if (session.status === "question")
    return <span className="session-metric mono metric-approval">待回复</span>;
  if (session.status === "running") {
    const label = session.elapsed ? session.elapsed : "运行中";
    return (
      <span
        className="session-metric mono metric-working"
        title={session.elapsed ? `运行中 ${session.elapsed}` : "运行中"}
      >
        {label}
      </span>
    );
  }
  if (session.diffStat) {
    const m = /^(\+\d+)\s+(-\d+)$/.exec(session.diffStat.trim());
    if (m?.[1] && m[2]) {
      return (
        <span className="session-metric mono">
          <span className="diff-add">{m[1]}</span>{" "}
          <span className="diff-del">{m[2]}</span>
        </span>
      );
    }
    return <span className="session-metric mono">{session.diffStat}</span>;
  }
  return <span className="session-metric mono">{session.updatedLabel}</span>;
}

function renderSubagentRightMetric(
  session: SessionItem,
  pres: DesktopSubagentPresentation,
  nowMs?: number,
  isError = false,
  hoverOnly = false,
) {
  const baseClass = hoverOnly
    ? "session-metric subagent-hover-metric mono"
    : "session-metric mono";
  if (pres.tone === "waiting") {
    const label = pres.waitingKind === "question" ? "待回复" : "待审批";
    return <span className={`${baseClass} metric-approval`}>{label}</span>;
  }
  const duration = formatSubagentDuration(session, nowMs);
  if (pres.tone === "running") {
    const label = duration || "运行中";
    return (
      <span
        className={`${baseClass} metric-working`}
        title={label === "运行中" ? "运行中" : `运行中 ${label}`}
      >
        {label}
      </span>
    );
  }
  if (pres.tone === "error" || isError) {
    return (
      <span className={`${baseClass} metric-error`} title="子代理执行失败">
        失败
      </span>
    );
  }
  if (!duration) return null;
  return <span className={baseClass}>{duration}</span>;
}

function renderSubagentTogglePill(
  sessionId: string,
  summary: SubagentSummary,
  expanded: boolean,
  onToggle?: (id: string) => void,
  compact = false,
) {
  const title = formatSubagentSummaryTooltip(summary);
  const toneClass =
    summary.attentionCount > 0
      ? " is-approval"
      : summary.runningCount > 0
        ? " is-working"
        : "";

  return (
    <button
      type="button"
      tabIndex={-1}
      className={`subagent-toggle-pill${toneClass}${expanded ? " is-expanded" : ""}${compact ? " is-compact" : ""}`}
      aria-expanded={expanded}
      aria-label={
        expanded
          ? `收起 ${summary.total} 个子代理`
          : `展开 ${summary.total} 个子代理`
      }
      title={title}
      data-testid="subagent-toggle-pill"
      onClick={(e) => {
        e.stopPropagation();
        onToggle?.(sessionId);
      }}
    >
      {summary.attentionCount > 0 ? (
        <>
          <span className="subagent-pill-dot is-approval" aria-hidden="true" />
          <span className="tnum">{summary.attentionCount}</span>
        </>
      ) : summary.runningCount > 0 ? (
        <>
          <span
            className="subagent-pill-dot is-working pulse-dot"
            aria-hidden="true"
          />
          <span className="tnum">{summary.runningCount}</span>
        </>
      ) : (
        <>
          {expanded ? (
            <ChevronDown
              size={10}
              className="subagent-pill-icon"
              aria-hidden="true"
            />
          ) : (
            <ChevronRight
              size={10}
              className="subagent-pill-icon"
              aria-hidden="true"
            />
          )}
          <span className="tnum">{summary.total}</span>
        </>
      )}
    </button>
  );
}

export function SidebarRow({
  session,
  active,
  isCursor = false,
  isPrimaryFocus = false,
  isPeeking = false,
  groupBy,
  inWorktreeSubnode = false,
  subagentSummary,
  subagentExpanded = false,
  onToggleSubagents,
  subagentDepth = 0,
  isSubagentError = false,
  isRenaming,
  draggable,
  isDragOver,
  onSelect,
  onFocusRow,
  onRequestArchive,
  onRestore,
  liveNowMs,
  onStartRename,
  onCommitRename,
  onCancelRename,
  onOpenContextMenu,
  onShowPeek,
  onHidePeek,
  drag,
}: SidebarRowProps) {
  const rowRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const peekTimerRef = useRef<number | null>(null);
  const sessionIdRef = useRef(session.id);
  const onHidePeekRef = useRef(onHidePeek);
  const composingRef = useRef(false);
  const cancelledRef = useRef(false);
  const committedRef = useRef(false);
  const [draft, setDraft] = useState(session.title);

  sessionIdRef.current = session.id;
  onHidePeekRef.current = onHidePeek;

  const isDraft = Boolean(session.isDraft);
  const isSubagent = isSubagentSession(session);
  const isSubagentChildRow = subagentDepth > 0;
  const subagentPres = isSubagent
    ? deriveDesktopSubagentPresentation({
        session,
        nowMs: liveNowMs ?? session.subagentTiming?.active?.through,
      })
    : null;
  const effectiveSubagentError = Boolean(
    isSubagentError || subagentPres?.tone === "error",
  );
  const hasSubagents = Boolean(subagentSummary && subagentSummary.total > 0);
  const subagentDisplayTitle = isSubagent
    ? getSubagentDisplayTitle(session)
    : session.title;
  const subagentModeHint = isSubagent ? getSubagentModeHint(session) : null;
  const isDraftWorktree =
    isDraft &&
    (session.draftGit?.mode === "worktree" ||
      session.draftGit?.mode === "existing-worktree");
  const isWorktree = Boolean(session.isWorktree) || isDraftWorktree;
  const isBusy =
    !isDraft &&
    (session.status === "running" ||
      session.status === "approval" ||
      session.status === "question");
  const hasBusyDescendant = Boolean(
    !isDraft && subagentSummary && subagentSummary.busyCount > 0,
  );
  const hasUnreadDescendant = Boolean(
    !isDraft &&
      !hasBusyDescendant &&
      subagentSummary &&
      subagentSummary.unreadCount > 0,
  );
  const isUnreadCompleted =
    !isBusy &&
    !hasBusyDescendant &&
    !isDraft &&
    (session.unread || hasUnreadDescendant);
  const branchLabel =
    session.branch?.trim() ||
    (isDraft
      ? session.draftGit?.mode === "existing-worktree"
        ? session.draftGit.worktreeBranch?.trim()
        : session.draftGit?.mode === "worktree"
          ? session.draftGit.branchName?.trim()
          : ""
      : "") ||
    "";
  const isDelegatedByChief = session.delegatedByChief === true;
  const showMetaOnLine2 =
    groupBy === "status"
      ? true
      : !inWorktreeSubnode && (isWorktree || Boolean(branchLabel));
  const showLine2 =
    !isSubagentChildRow &&
    (showMetaOnLine2 || hasSubagents || isDelegatedByChief);
  const line2Text =
    groupBy === "status"
      ? isDraft
        ? branchLabel
          ? `${session.project} · ${branchLabel}`
          : session.project
        : session.project
      : branchLabel;
  const clearPeekTimer = () => {
    if (peekTimerRef.current !== null) {
      window.clearTimeout(peekTimerRef.current);
      peekTimerRef.current = null;
    }
  };

  useEffect(() => {
    if (!isCursor) return;
    rowRef.current?.scrollIntoView({ block: "nearest" });
  }, [isCursor]);

  useEffect(() => {
    if (!isRenaming) return;
    clearPeekTimer();
    setDraft(session.title);
    cancelledRef.current = false;
    committedRef.current = false;
    composingRef.current = false;
    const frame = requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [isRenaming, session.title]);

  useEffect(() => {
    if (!active) return;
    clearPeekTimer();
    onHidePeekRef.current(sessionIdRef.current, "hover");
  }, [active]);

  useEffect(() => {
    return () => {
      clearPeekTimer();
      onHidePeekRef.current(sessionIdRef.current, "hover");
    };
  }, []);

  const handleToggleSubagents = onToggleSubagents
    ? (id: string) => {
        clearPeekTimer();
        onHidePeek(id);
        onToggleSubagents(id);
      }
    : undefined;

  const commitRename = () => {
    if (cancelledRef.current || committedRef.current) return;
    committedRef.current = true;
    const trimmed = draft.trim();
    if (trimmed && trimmed !== session.title)
      onCommitRename(session.id, trimmed);
    else onCancelRename();
  };

  const subagentRowTooltip = isSubagentChildRow
    ? [
        subagentDisplayTitle,
        effectiveSubagentError ? "执行失败" : null,
        subagentModeHint,
      ]
        .filter(Boolean)
        .join(" · ")
    : undefined;

  return (
    <div
      ref={rowRef}
      className={`session-row ${isDraft ? "session-row-draft" : ""} ${isSubagentChildRow ? "session-row-subagent" : !showLine2 ? "session-row-compact" : ""} ${active ? "active" : ""} ${isCursor ? "cursor" : ""} ${isDragOver ? "drag-over" : ""}`}
      role="button"
      tabIndex={isRenaming ? -1 : 0}
      aria-expanded={hasSubagents ? subagentExpanded : undefined}
      title={subagentRowTooltip}
      draggable={!isDraft && !isSubagentChildRow && draggable && !isRenaming}
      data-session-id={session.id}
      data-draft={isDraft ? "true" : undefined}
      data-subagent={isSubagent ? "true" : undefined}
      data-subagent-depth={isSubagentChildRow ? String(subagentDepth) : undefined}
      data-subagent-mode={session.subagentMode}
      data-focus-primary={isPrimaryFocus ? "true" : undefined}
      onFocus={() => {
        if (!isRenaming) onFocusRow?.(session.id);
      }}
      onClick={() => {
        if (!isRenaming) {
          clearPeekTimer();
          onHidePeek(session.id);
          onSelect(session.id);
        }
      }}
      onContextMenu={(e) => {
        e.preventDefault();
        if (isDraft) return;
        clearPeekTimer();
        onHidePeek(session.id);
        onOpenContextMenu(session, e.clientX, e.clientY);
      }}
      onMouseEnter={() => {
        if (isDraft || active || isRenaming) return;
        clearPeekTimer();
        peekTimerRef.current = window.setTimeout(() => {
          peekTimerRef.current = null;
          const rect = rowRef.current?.getBoundingClientRect();
          if (rect) onShowPeek(session, rect, "hover");
        }, 700);
      }}
      onMouseLeave={() => {
        clearPeekTimer();
        onHidePeek(session.id, "hover");
      }}
      onMouseDown={() => clearPeekTimer()}
      onBlur={() => onHidePeek(session.id)}
      onDragStart={(e) => {
        if (isDraft) {
          e.preventDefault();
          return;
        }
        clearPeekTimer();
        onHidePeek(session.id);
        drag.onStart(session, e);
      }}
      onDragOver={(e) => {
        if (!isDraft) drag.onOver(session, e);
      }}
      onDragLeave={() => {
        if (!isDraft) drag.onLeave(session.id);
      }}
      onDrop={(e) => {
        if (!isDraft) drag.onDrop(session, e);
      }}
      onDragEnd={() => {
        if (!isDraft) drag.onEnd();
      }}
      onKeyDown={(e) => {
        if (isRenaming || e.nativeEvent.isComposing || e.keyCode === 229)
          return;
        if (e.key === "Escape" && isPeeking) {
          e.preventDefault();
          e.stopPropagation();
          onHidePeek(session.id);
        }
      }}
    >
      <span className="session-slot">
        {isDraft ? (
          <PenLine size={11} className="draft-slot-icon" aria-hidden="true" />
        ) : (subagentPres ? subagentPres.tone === "waiting" : session.status === "approval" || session.status === "question") ? (
          <span className="status-dot dot-approval" aria-hidden="true" />
        ) : (subagentPres ? subagentPres.tone === "running" : session.status === "running") ? (
          <span
            className={`status-dot dot-working${isSubagentChildRow ? " pulse-dot" : ""}`}
            aria-hidden="true"
          />
        ) : effectiveSubagentError ? (
          <span
            className="status-dot dot-error"
            role="img"
            aria-label="执行失败"
            title="执行失败"
            data-testid="subagent-error-dot"
          />
        ) : isUnreadCompleted ? (
          <span
            className="status-dot dot-unread"
            role="img"
            aria-label="已完成，待查看"
            title="已完成，待查看"
            data-testid="session-unread-dot"
          />
        ) : isSubagentChildRow ? (
          <span className="subagent-settled-dot" aria-hidden="true" />
        ) : null}
      </span>

      <div className="session-content">
        <div className="session-line1">
          {isRenaming && !isSubagent ? (
            <input
              ref={inputRef}
              type="text"
              className="session-rename-input"
              aria-label="重命名会话"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
              }}
              onBlur={commitRename}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (
                  e.nativeEvent.isComposing ||
                  e.keyCode === 229 ||
                  composingRef.current
                )
                  return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitRename();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  cancelledRef.current = true;
                  onCancelRename();
                }
              }}
            />
          ) : isSubagentChildRow ? (
            <div className="subagent-line-left">
              {hasSubagents &&
                subagentSummary &&
                renderSubagentTogglePill(
                  session.id,
                  subagentSummary,
                  subagentExpanded,
                  handleToggleSubagents,
                  true,
                )}
              <span
                className={`session-title subagent-title ${isUnreadCompleted ? "unread" : ""}`}
              >
                {subagentDisplayTitle}
              </span>
            </div>
          ) : (
            <>
              <span
                className={`session-title ${isUnreadCompleted ? "unread" : ""}`}
                onDoubleClick={(e) => {
                  if (isDraft || session.archived || isSubagent) return;
                  e.stopPropagation();
                  onStartRename(session.id);
                }}
              >
                {isDraft ? "新会话" : subagentDisplayTitle}
              </span>
              {isDraft ? (
                <span
                  className="session-metric draft-row-tag"
                  title="发送首条消息后创建持久会话"
                >
                  草稿
                </span>
              ) : isSubagent && subagentPres ? (
                renderSubagentRightMetric(
                  session,
                  subagentPres,
                  liveNowMs,
                  effectiveSubagentError,
                )
              ) : (
                renderRightMetric(session)
              )}
            </>
          )}
        </div>

        {showLine2 && (
          <div className="session-line2">
            {hasSubagents &&
              subagentSummary &&
              renderSubagentTogglePill(
                session.id,
                subagentSummary,
                subagentExpanded,
                handleToggleSubagents,
              )}
            {showMetaOnLine2 && (
              <>
                {groupBy === "status" && session.isRemote && (
                  <span className="host-chip">{session.hostName}</span>
                )}
                {isWorktree ? (
                  <>
                    {groupBy === "status" && session.project && (
                      <>
                        <span
                          className="session-meta-text mono"
                          title={session.project}
                        >
                          {session.project}
                        </span>
                        <span className="session-meta-sep" aria-hidden="true">
                          ·
                        </span>
                      </>
                    )}
                    <span
                      className="session-wt-meta mono"
                      title={
                        branchLabel ? `Worktree · ${branchLabel}` : "Worktree"
                      }
                      data-testid="sidebar-row-worktree-meta"
                    >
                      <GitFork
                        size={11}
                        className="session-wt-icon"
                        aria-hidden="true"
                      />
                      <span className="session-meta-text">
                        {branchLabel || "worktree"}
                      </span>
                    </span>
                  </>
                ) : (
                  <span className="session-meta-text mono" title={line2Text}>
                    {line2Text}
                  </span>
                )}
              </>
            )}
            {isDelegatedByChief && (
              <span
                className="session-delegated-tag"
                title="由 Metis 委派创建"
                data-testid="sidebar-row-delegated-tag"
              >
                Metis 委派
              </span>
            )}
          </div>
        )}
      </div>

      {!isRenaming && !isDraft && (
        <div className="session-hover-actions">
          {isSubagentChildRow &&
            subagentPres &&
            renderSubagentRightMetric(
              session,
              subagentPres,
              liveNowMs,
              effectiveSubagentError,
              true,
            )}
          {session.archived ? (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              onClick={(e) => {
                e.stopPropagation();
                clearPeekTimer();
                onHidePeek(session.id);
                onRestore(session);
              }}
              aria-label="恢复会话"
              title="恢复"
            >
              <RotateCcw size={13} />
            </button>
          ) : !isBusy && !isSubagentChildRow ? (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              onClick={(e) => {
                e.stopPropagation();
                clearPeekTimer();
                onHidePeek(session.id);
                onRequestArchive(session);
              }}
              aria-label="归档会话"
              title="归档"
            >
              <Archive size={13} />
            </button>
          ) : null}
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            aria-label="更多操作"
            title="更多操作"
            onClick={(e) => {
              e.stopPropagation();
              clearPeekTimer();
              onHidePeek(session.id);
              const r = e.currentTarget.getBoundingClientRect();
              onOpenContextMenu(session, r.right - 180, r.bottom + 4);
            }}
          >
            <MoreHorizontal size={13} />
          </button>
        </div>
      )}
    </div>
  );
}
