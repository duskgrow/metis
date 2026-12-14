import { useEffect, useRef, useState } from "react";
import {
  Archive,
  GitFork,
  MoreHorizontal,
  PenLine,
  Pin,
  RotateCcw,
} from "lucide-react";
import type { SessionGroupBy, SessionItem } from "../bridge/types";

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
  isRenaming: boolean;
  draggable: boolean;
  isDragOver: boolean;
  onSelect: (id: string) => void;
  onFocusRow?: (id: string) => void;
  onRequestArchive: (session: SessionItem) => void;
  onRestore: (session: SessionItem) => void;
  onPinToggle: (id: string) => void;
  onFork?: (session: SessionItem) => void;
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

export function SidebarRow({
  session,
  active,
  isCursor = false,
  isPrimaryFocus = false,
  isPeeking = false,
  groupBy,
  inWorktreeSubnode = false,
  isRenaming,
  draggable,
  isDragOver,
  onSelect,
  onFocusRow,
  onRequestArchive,
  onRestore,
  onPinToggle,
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
  const composingRef = useRef(false);
  const cancelledRef = useRef(false);
  const committedRef = useRef(false);
  const [draft, setDraft] = useState(session.title);

  const isDraft = Boolean(session.isDraft);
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
  const showLine2 =
    groupBy === "status"
      ? true
      : !inWorktreeSubnode && (isWorktree || Boolean(branchLabel));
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

  useEffect(() => () => clearPeekTimer(), []);

  const commitRename = () => {
    if (cancelledRef.current || committedRef.current) return;
    committedRef.current = true;
    const trimmed = draft.trim();
    if (trimmed && trimmed !== session.title)
      onCommitRename(session.id, trimmed);
    else onCancelRename();
  };

  return (
    <div
      ref={rowRef}
      className={`session-row ${isDraft ? "session-row-draft" : ""} ${!showLine2 ? "session-row-compact" : ""} ${active ? "active" : ""} ${isCursor ? "cursor" : ""} ${isDragOver ? "drag-over" : ""}`}
      role="button"
      tabIndex={isRenaming ? -1 : 0}
      draggable={!isDraft && draggable && !isRenaming}
      data-session-id={session.id}
      data-draft={isDraft ? "true" : undefined}
      data-focus-primary={isPrimaryFocus ? "true" : undefined}
      onFocus={() => {
        if (!isRenaming) onFocusRow?.(session.id);
      }}
      onClick={() => {
        if (!isRenaming) {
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
      <span className="session-slot" aria-hidden="true">
        {isDraft ? (
          <PenLine size={11} className="draft-slot-icon" />
        ) : session.status === "approval" || session.status === "question" ? (
          <span className="status-dot dot-approval" />
        ) : session.status === "running" ? (
          <span className="status-dot dot-working" />
        ) : session.pinned ? (
          <Pin size={11} className="pin-slot-icon" />
        ) : null}
      </span>

      <div className="session-content">
        <div className="session-line1">
          {isRenaming ? (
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
          ) : (
            <>
              <span
                className={`session-title ${!isDraft && session.unread ? "unread" : ""}`}
                onDoubleClick={(e) => {
                  if (isDraft || session.archived) return;
                  e.stopPropagation();
                  onStartRename(session.id);
                }}
              >
                {isDraft ? "新会话" : session.title}
              </span>
              {isDraft ? (
                <span
                  className="session-metric draft-row-tag"
                  title="发送首条消息后创建持久会话"
                >
                  草稿
                </span>
              ) : (
                renderRightMetric(session)
              )}
            </>
          )}
        </div>

        {showLine2 && (
          <div className="session-line2">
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
                  title={branchLabel ? `Worktree · ${branchLabel}` : "Worktree"}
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
          </div>
        )}
      </div>

      {!isRenaming && !isDraft && (
        <div
          className="session-hover-actions"
          onClick={(e) => e.stopPropagation()}
        >
          {session.archived ? (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              onClick={() => onRestore(session)}
              aria-label="恢复会话"
              title="恢复"
            >
              <RotateCcw size={13} />
            </button>
          ) : isBusy ? (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              onClick={() => onPinToggle(session.id)}
              aria-label={session.pinned ? "取消置顶" : "置顶会话"}
              title={session.pinned ? "取消置顶" : "置顶"}
            >
              <Pin size={13} />
            </button>
          ) : (
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              onClick={() => onRequestArchive(session)}
              aria-label="归档会话"
              title="归档"
            >
              <Archive size={13} />
            </button>
          )}
          <button
            type="button"
            className="icon-btn icon-btn-sm"
            aria-label="更多操作"
            title="更多操作"
            onClick={(e) => {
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
