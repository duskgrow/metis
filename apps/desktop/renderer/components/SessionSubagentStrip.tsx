import { useMemo, useState } from "react";
import {
  AlertCircle,
  ArrowUpRight,
  Bot,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Square,
} from "lucide-react";
import {
  formatCompactTokenCount,
  formatDurationMs,
  type SubagentPresentationTone,
} from "@metis/client-core/presentation";
import { formatMetisRoleLabel } from "@metis/protocol/roles";
import { deriveDesktopSubagentPresentation } from "../bridge/subagent-presentation";
import type { SessionItem } from "../bridge/types";
import { useLiveElapsedMs } from "./useLiveElapsedMs";

export interface SessionSubagentStripProps {
  readonly parentSessionId: string;
  readonly childSubagents: readonly SessionItem[];
  readonly onSelectSubagent: (sessionId: string) => void;
  readonly onStopSubagent?: (sessionId: string) => void;
  readonly defaultExpanded?: boolean;
  readonly now?: () => number;
}

const TONE_SORT_RANK: Readonly<Record<SubagentPresentationTone, number>> = {
  waiting: 0,
  running: 1,
  error: 2,
  done: 3,
  stopped: 4,
};

export function collectChildSubagents(
  parentSessionId: string | null | undefined,
  sessions: readonly SessionItem[] | undefined,
): readonly SessionItem[] {
  const pid = parentSessionId?.trim();
  if (!pid || !sessions || sessions.length === 0) return [];
  return sessions.filter(
    (s) =>
      s.origin === "subagent" &&
      s.parentSessionId === pid &&
      !s.archived &&
      !s.isDraft,
  );
}

function resolveSubagentDisplay(child: SessionItem): {
  readonly roleText: string;
  readonly taskText: string;
} {
  const roleFromMeta =
    formatMetisRoleLabel(child.roleId, child.roleName) ||
    child.roleName?.trim() ||
    child.subagentName?.trim() ||
    "";
  const rawTitle =
    child.subagentLabel?.trim() ||
    child.title?.trim() ||
    child.subagentName?.trim() ||
    "子代理";

  if (!roleFromMeta || roleFromMeta.toLowerCase() === rawTitle.toLowerCase()) {
    return { roleText: rawTitle, taskText: "" };
  }
  return { roleText: roleFromMeta, taskText: rawTitle };
}

function SubagentLiveElapsed({
  session,
  now = Date.now,
}: {
  readonly session: SessionItem;
  readonly now?: () => number;
}) {
  const pres = deriveDesktopSubagentPresentation({ session, nowMs: now() });
  const liveElapsedMs = useLiveElapsedMs({
    active: pres.isActive,
    startedAtMs: pres.startedAtMs,
    settledMs: pres.isActive ? pres.settledBaseMs : pres.elapsedMs,
    minElapsedMs: pres.minElapsedMs,
    cadence: "second",
    now,
  });
  const display =
    liveElapsedMs > 0
      ? formatDurationMs(liveElapsedMs, {
          variant: "compact",
          live: pres.isActive,
        })
      : pres.fallbackElapsedLabel || (pres.isActive ? "0s" : "");

  if (!display) return null;
  return (
    <span className="subagent-strip-elapsed mono tnum">{display}</span>
  );
}

function SubagentToneGlyph({ tone }: { readonly tone: SubagentPresentationTone }) {
  if (tone === "done") {
    return (
      <Check
        size={10}
        className="subagent-strip-glyph is-done"
        aria-hidden="true"
      />
    );
  }
  if (tone === "error") {
    return (
      <AlertCircle
        size={10}
        className="subagent-strip-glyph is-error"
        aria-hidden="true"
      />
    );
  }
  return (
    <span
      className={`subagent-strip-dot is-${tone}`}
      aria-hidden="true"
    />
  );
}

export function SessionSubagentStrip({
  parentSessionId,
  childSubagents,
  onSelectSubagent,
  onStopSubagent,
  defaultExpanded = false,
  now = Date.now,
}: SessionSubagentStripProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  const enriched = useMemo(() => {
    const nowMs = now();
    return childSubagents
      .map((child, idx) => {
        const pres = deriveDesktopSubagentPresentation({
          session: child,
          nowMs,
        });
        const display = resolveSubagentDisplay(child);
        return { child, pres, display, idx };
      })
      .sort(
        (a, b) =>
          (TONE_SORT_RANK[a.pres.tone] ?? 9) -
            (TONE_SORT_RANK[b.pres.tone] ?? 9) || a.idx - b.idx,
      );
  }, [childSubagents, now]);

  // Calm UI zero-height: do not render when parent session has 0 child subagents
  if (enriched.length === 0) {
    return null;
  }

  let runningCount = 0;
  let waitingCount = 0;
  let errorCount = 0;
  for (const entry of enriched) {
    if (entry.pres.tone === "waiting") waitingCount += 1;
    else if (entry.pres.tone === "running") runningCount += 1;
    else if (entry.pres.tone === "error") errorCount += 1;
  }

  const summaryTone: "waiting" | "running" | "error" | "settled" =
    waitingCount > 0
      ? "waiting"
      : runningCount > 0
        ? "running"
        : errorCount > 0
          ? "error"
          : "settled";

  const summaryLabel =
    waitingCount > 0
      ? runningCount > 0
        ? `子代理调度 · ${waitingCount} 待拍板 · ${runningCount} 运行中`
        : `子代理调度 · ${waitingCount} 待拍板`
      : runningCount > 0
        ? `子代理调度 · ${runningCount} 运行中`
        : errorCount > 0
          ? `已调度 ${enriched.length} 个子代理 · ${errorCount} 异常`
          : `已调度 ${enriched.length} 个子代理`;

  return (
    <div
      className={`session-subagent-strip-wrap is-${summaryTone}${expanded ? " is-expanded" : ""}`}
      role="region"
      aria-label="子代理实时调度条"
      data-testid="session-subagent-strip"
      data-parent-session-id={parentSessionId}
      data-summary-tone={summaryTone}
    >
      <div className="session-subagent-strip">
        <button
          type="button"
          className={`subagent-strip-summary is-${summaryTone}`}
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          title={expanded ? "收起子代理明细" : "展开子代理明细"}
          data-testid="session-subagent-summary"
        >
          {summaryTone === "settled" ? (
            <Check size={11} className="subagent-strip-summary-icon" aria-hidden="true" />
          ) : summaryTone === "error" ? (
            <AlertCircle size={11} className="subagent-strip-summary-icon" aria-hidden="true" />
          ) : (
            <span
              className={`subagent-strip-summary-dot is-${summaryTone}`}
              aria-hidden="true"
            />
          )}
          <span className="tnum">{summaryLabel}</span>
        </button>

        <div
          className="session-subagent-chips"
          role="list"
          aria-label="子代理列表"
        >
          {enriched.map(({ child, pres, display }) => {
            const canStop =
              pres.isActive &&
              child.subagentCanCancel !== false &&
              typeof onStopSubagent === "function";
            const tooltip = [
              display.roleText,
              display.taskText,
              pres.label,
              "点击进入子代理会话",
            ]
              .filter(Boolean)
              .join(" · ");
            return (
              <div
                key={child.id}
                role="listitem"
                className={`subagent-strip-chip-wrap is-${pres.tone}${canStop ? " has-stop" : ""}`}
                data-testid={`session-subagent-chip-${child.id}`}
                data-subagent-tone={pres.tone}
              >
                <button
                  type="button"
                  className="subagent-strip-chip-btn"
                  title={tooltip}
                  onClick={() => onSelectSubagent(child.id)}
                >
                  <SubagentToneGlyph tone={pres.tone} />
                  <span className="subagent-strip-chip-role">
                    {display.roleText}
                  </span>
                  {display.taskText && (
                    <>
                      <span className="subagent-strip-chip-sep" aria-hidden="true">
                        ·
                      </span>
                      <span className="subagent-strip-chip-task is-truncate">
                        {display.taskText}
                      </span>
                    </>
                  )}
                  <SubagentLiveElapsed session={child} now={now} />
                </button>
                {canStop && (
                  <button
                    type="button"
                    className="subagent-strip-chip-stop"
                    aria-label={`停止子代理 ${display.roleText}`}
                    title="停止该子代理"
                    data-testid={`session-subagent-stop-${child.id}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      onStopSubagent!(child.id);
                    }}
                  >
                    <Square size={8} aria-hidden="true" />
                  </button>
                )}
              </div>
            );
          })}
        </div>

        <button
          type="button"
          className="subagent-strip-toggle-btn"
          aria-expanded={expanded}
          aria-label={expanded ? "收起子代理明细" : "展开子代理明细"}
          title={expanded ? "收起子代理明细" : "展开子代理明细"}
          onClick={() => setExpanded((v) => !v)}
          data-testid="session-subagent-expand-toggle"
        >
          <span className="tnum">{enriched.length}</span>
          {expanded ? (
            <ChevronUp size={12} aria-hidden="true" />
          ) : (
            <ChevronDown size={12} aria-hidden="true" />
          )}
        </button>
      </div>

      {expanded && (
        <div
          className="session-subagent-drawer"
          data-testid="session-subagent-drawer"
        >
          {enriched.map(({ child, pres, display }) => {
            const canStop =
              pres.isActive &&
              child.subagentCanCancel !== false &&
              typeof onStopSubagent === "function";
            const t = child.telemetry;
            const totalIn =
              (t.uncachedInputTokens ?? 0) +
              (t.cacheReadTokens ?? 0) +
              (t.cacheWriteTokens ?? 0);
            const totalOut = t.outputTokens ?? 0;
            const tokenStr =
              totalIn > 0 || totalOut > 0
                ? `${formatCompactTokenCount(totalIn)} / ${formatCompactTokenCount(totalOut)}`
                : "";
            return (
              <div
                key={child.id}
                className={`subagent-drawer-row is-${pres.tone}`}
                data-testid={`session-subagent-drawer-row-${child.id}`}
              >
                <button
                  type="button"
                  className="subagent-drawer-row-main"
                  onClick={() => onSelectSubagent(child.id)}
                >
                  <Bot
                    size={12}
                    className="subagent-drawer-bot"
                    aria-hidden="true"
                  />
                  <span className="subagent-drawer-role">
                    {display.roleText}
                  </span>
                  {display.taskText && (
                    <span className="subagent-drawer-task is-truncate">
                      {display.taskText}
                    </span>
                  )}
                  <span className={`subagent-drawer-status is-${pres.tone}`}>
                    <SubagentToneGlyph tone={pres.tone} />
                    <span>{pres.label}</span>
                  </span>
                  <span className="subagent-drawer-meta mono tnum">
                    <Clock size={10} aria-hidden="true" />
                    <SubagentLiveElapsed session={child} now={now} />
                  </span>
                  {tokenStr && (
                    <span className="subagent-drawer-tokens mono tnum">
                      {tokenStr}
                    </span>
                  )}
                  <ArrowUpRight
                    size={12}
                    className="subagent-drawer-jump"
                    aria-hidden="true"
                  />
                </button>
                {canStop && (
                  <button
                    type="button"
                    className="subagent-drawer-stop-btn"
                    onClick={() => onStopSubagent!(child.id)}
                    aria-label={`停止子代理 ${display.roleText}`}
                    title="停止子代理"
                  >
                    <Square size={9} aria-hidden="true" />
                    <span>停止</span>
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
