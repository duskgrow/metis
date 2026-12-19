import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import type { MetisPlanEntry, MetisPlanSnapshot } from "@metis/protocol/runtime";

export type PlanStripTone = "working" | "completed" | "failed" | "pending";

export interface SessionPlanSummary {
  readonly total: number;
  readonly completed: number;
  readonly progressPct: number;
  readonly tone: PlanStripTone;
  readonly glyph: "◉" | "✓" | "✕" | "○";
  readonly allCompleted: boolean;
  readonly currentEntry?: MetisPlanEntry;
  readonly headline: string;
}

export function summarizeSessionPlan(
  plan: MetisPlanSnapshot | null | undefined,
): SessionPlanSummary | null {
  if (!plan || plan.entries.length === 0) return null;
  const entries = plan.entries;
  const total = entries.length;
  const completed = entries.filter((e) => e.status === "completed").length;
  const inProgress = entries.find((e) => e.status === "in_progress");
  const failed = entries.find((e) => e.status === "failed");
  const pending = entries.find((e) => e.status === "pending");
  const allCompleted = completed === total;

  let tone: PlanStripTone;
  let glyph: SessionPlanSummary["glyph"];
  if (allCompleted) {
    tone = "completed";
    glyph = "✓";
  } else if (inProgress) {
    tone = "working";
    glyph = "◉";
  } else if (failed) {
    tone = "failed";
    glyph = "✕";
  } else {
    tone = "working";
    glyph = "◉";
  }

  const currentEntry =
    inProgress ?? failed ?? pending ?? entries[entries.length - 1];
  const progressPct = total > 0 ? Math.round((completed / total) * 100) : 0;
  const headline = allCompleted
    ? `计划已完成 ${total}/${total}`
    : `计划 ${completed}/${total}${currentEntry ? ` · ${currentEntry.content}` : ""}`;

  return {
    total,
    completed,
    progressPct,
    tone,
    glyph,
    allCompleted,
    currentEntry,
    headline,
  };
}

function entryStatusGlyph(status: MetisPlanEntry["status"]): string {
  switch (status) {
    case "completed":
      return "✓";
    case "in_progress":
      return "◉";
    case "failed":
    case "cancelled":
      return "✕";
    case "pending":
    default:
      return "○";
  }
}

export interface SessionPlanStripProps {
  readonly sessionId?: string;
  readonly plan?: MetisPlanSnapshot | null;
  readonly hostOffline?: boolean;
  readonly hasBottomDock?: boolean;
  readonly defaultExpanded?: boolean;
  readonly shortcutHint?: string;
}

export function SessionPlanStrip({
  sessionId,
  plan,
  hostOffline = false,
  hasBottomDock = false,
  defaultExpanded = false,
  shortcutHint = "g l",
}: SessionPlanStripProps) {
  const summary = useMemo(() => summarizeSessionPlan(plan), [plan]);
  const [expanded, setExpanded] = useState(
    () => defaultExpanded && !hasBottomDock,
  );
  const prevSessionIdRef = useRef(sessionId);
  const prevAllCompletedRef = useRef(Boolean(summary?.allCompleted));
  const isExpanded = Boolean(plan && summary) && expanded && !hasBottomDock;

  // Reset expansion state when switching sessions
  useEffect(() => {
    if (prevSessionIdRef.current !== sessionId) {
      prevSessionIdRef.current = sessionId;
      setExpanded(false);
    }
  }, [sessionId]);

  // Auto-collapse when BottomDock becomes active
  useEffect(() => {
    if (hasBottomDock) {
      setExpanded(false);
    }
  }, [hasBottomDock]);

  // Auto-collapse when plan converges to all completed
  useEffect(() => {
    const isNowAllCompleted = Boolean(summary?.allCompleted);
    if (isNowAllCompleted && !prevAllCompletedRef.current) {
      setExpanded(false);
    }
    prevAllCompletedRef.current = isNowAllCompleted;
  }, [summary?.allCompleted]);

  // Listen to `g l` chord toggle event (no-op while yielding to BottomDock)
  useEffect(() => {
    if (!summary || hasBottomDock || typeof window === "undefined") return;
    const onToggle = () => {
      setExpanded((prev) => !prev);
    };
    window.addEventListener("metis:plan-strip-toggle", onToggle);
    return () => {
      window.removeEventListener("metis:plan-strip-toggle", onToggle);
    };
  }, [summary, hasBottomDock]);

  // Collapse on Escape when visibly expanded (IME-safe; yields to modals, popovers, and focused inputs)
  useEffect(() => {
    if (!isExpanded || typeof window === "undefined") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape") return;
      if (
        document.querySelector(
          '.modal-backdrop, .popover-menu, .sb-popover, [role="dialog"], [aria-modal="true"]',
        )
      ) {
        return;
      }
      const activeEl = document.activeElement;
      if (
        activeEl instanceof HTMLInputElement ||
        activeEl instanceof HTMLTextAreaElement ||
        activeEl instanceof HTMLSelectElement ||
        (activeEl instanceof HTMLElement && activeEl.isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      setExpanded(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [isExpanded]);

  if (!plan || !summary) return null;

  return (
    <div
      className={`plan-strip tone-${summary.tone}${isExpanded ? " is-expanded" : ""}${summary.allCompleted ? " is-completed" : ""}${hasBottomDock ? " is-dock-compact" : ""}`}
      data-testid="session-plan-strip"
      data-expanded={isExpanded ? "true" : "false"}
      data-tone={summary.tone}
      role="region"
      aria-label="执行计划"
    >
      {isExpanded && (
        <div
          className="plan-strip-drawer"
          data-testid="session-plan-drawer"
          role="list"
          aria-label="计划步骤清单"
        >
          {plan.title && (
            <div className="plan-strip-drawer-title">{plan.title}</div>
          )}
          {plan.entries.map((entry, idx) => (
            <div
              key={entry.id ?? `${idx}-${entry.content.slice(0, 24)}`}
              className={`plan-step status-${entry.status}`}
              role="listitem"
              data-status={entry.status}
              data-priority={entry.priority ?? undefined}
            >
              <span
                className={`plan-step-glyph status-${entry.status}`}
                aria-hidden="true"
              >
                {entryStatusGlyph(entry.status)}
              </span>
              <span className="plan-step-content">{entry.content}</span>
              {entry.priority === "high" && (
                <span
                  className="plan-step-priority-dot"
                  title="高优先级"
                  aria-label="高优先级"
                  data-testid="plan-step-high-priority"
                />
              )}
            </div>
          ))}
        </div>
      )}

      <button
        type="button"
        className="plan-strip-bar"
        onClick={() => {
          if (!hasBottomDock) setExpanded((v) => !v);
        }}
        aria-expanded={isExpanded}
        aria-label={isExpanded ? "收起执行计划" : "展开执行计划"}
        title={`${summary.headline} (${shortcutHint})`}
        data-testid="session-plan-toggle"
      >
        <span
          className={`plan-strip-glyph tone-${summary.tone}`}
          aria-hidden="true"
        >
          {summary.glyph}
        </span>
        <span className="plan-strip-headline tnum">{summary.headline}</span>
        {hostOffline && (
          <span
            className="plan-strip-offline-badge"
            data-testid="plan-strip-offline"
          >
            离线
          </span>
        )}
        <span
          className="plan-strip-progress"
          role="progressbar"
          aria-valuenow={summary.completed}
          aria-valuemin={0}
          aria-valuemax={summary.total}
          aria-label={`已完成 ${summary.completed} / ${summary.total}`}
        >
          <span
            className={`plan-strip-progress-fill tone-${summary.tone}`}
            style={{ width: `${summary.progressPct}%` }}
          />
        </span>
        <span className="plan-strip-toggle-hint">
          <kbd className="plan-strip-kbd mono">{shortcutHint}</kbd>
          {isExpanded ? (
            <ChevronDown size={12} aria-hidden="true" />
          ) : (
            <ChevronUp size={12} aria-hidden="true" />
          )}
        </span>
      </button>
    </div>
  );
}
