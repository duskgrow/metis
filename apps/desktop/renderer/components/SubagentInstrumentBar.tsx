import { useEffect, useState } from "react";
import { ArrowLeft, Bot, Clock, Cpu, Square } from "lucide-react";
import type { SessionItem } from "../bridge/types";
import { formatElapsed, nextElapsedTickDelayMs } from "./turn-timer-utils";

export interface SubagentInstrumentBarProps {
  readonly session: SessionItem;
  readonly parentSessionTitle?: string;
  readonly onStopSubagent?: (sessionId: string) => void;
  readonly onReturnToParent?: (parentSessionId: string) => void;
  readonly now?: () => number;
}

function formatCompactTokens(n?: number): string {
  if (n == null || !Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) {
    return `${n >= 100_000 ? Math.round(n / 1_000) : (n / 1_000).toFixed(1)}k`;
  }
  return String(Math.round(n));
}

export function resolveSubagentStatusMeta(session: SessionItem): {
  readonly tone: "running" | "done" | "stopped";
  readonly label: string;
} {
  if (
    session.status === "running" ||
    session.status === "approval" ||
    session.status === "question"
  ) {
    return { tone: "running", label: "运行中" };
  }
  if (
    session.archived ||
    session.subagentTiming?.lastTurnCompleted === false
  ) {
    return { tone: "stopped", label: "已停止" };
  }
  return { tone: "done", label: "已完成" };
}

export function computeSubagentElapsedMs(
  session: SessionItem,
  nowMs: number,
  fallbackStartedAtMs?: number,
): number {
  const isRunning =
    session.status === "running" ||
    session.status === "approval" ||
    session.status === "question";
  const timing = session.subagentTiming;
  if (timing) {
    const settled = Number.isFinite(timing.settledMs)
      ? Math.max(0, timing.settledMs)
      : 0;
    if (timing.active && Number.isFinite(timing.active.since)) {
      const end = isRunning
        ? Math.max(nowMs, timing.active.through || timing.active.since)
        : Math.max(timing.active.through || timing.active.since, timing.active.since);
      return settled + Math.max(0, end - timing.active.since);
    }
    return settled;
  }
  const lastTurnMs = session.telemetry?.totalMs;
  if (typeof lastTurnMs === "number" && Number.isFinite(lastTurnMs) && lastTurnMs > 0) {
    return lastTurnMs;
  }
  if (isRunning && fallbackStartedAtMs !== undefined) {
    return Math.max(0, nowMs - fallbackStartedAtMs);
  }
  return 0;
}

export function SubagentInstrumentBar({
  session,
  parentSessionTitle,
  onStopSubagent,
  onReturnToParent,
  now = () => Date.now(),
}: SubagentInstrumentBarProps) {
  const statusMeta = resolveSubagentStatusMeta(session);
  const isRunning = statusMeta.tone === "running";
  const [mountStartedAtMs] = useState<number>(() => now());
  const [tickNowMs, setTickNowMs] = useState<number>(() => now());

  const originMs =
    session.subagentTiming?.active?.since ?? mountStartedAtMs;

  useEffect(() => {
    if (!isRunning) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const current = now();
      const delay = nextElapsedTickDelayMs(current, originMs);
      timer = setTimeout(() => {
        if (!alive) return;
        setTickNowMs(now());
        schedule();
      }, delay);
    };
    schedule();
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [isRunning, originMs, now]);

  const roleLabel =
    session.subagentLabel?.trim() ||
    session.subagentName?.trim() ||
    session.title?.trim() ||
    "子代理";

  const elapsedMs = computeSubagentElapsedMs(
    session,
    tickNowMs,
    mountStartedAtMs,
  );
  const elapsedDisplay =
    elapsedMs > 0
      ? formatElapsed(elapsedMs, { live: isRunning })
      : session.elapsed?.trim() || (isRunning ? "0s" : "—");

  const modelLabel =
    session.model?.trim() || session.provider?.trim() || "";

  const t = session.telemetry;
  const inputTokens =
    (t.uncachedInputTokens ?? 0) +
    (t.cacheReadTokens ?? 0) +
    (t.cacheWriteTokens ?? 0);
  const outputTokens = t.outputTokens ?? 0;
  const hasDetailedTokens = inputTokens > 0 || outputTokens > 0;
  const tokenSummary = hasDetailedTokens
    ? `输入 ${formatCompactTokens(inputTokens)} / 输出 ${formatCompactTokens(outputTokens)}`
    : t.contextTokens?.trim()
      ? `上下文 ${t.contextTokens.trim()}`
      : "";

  const canStop =
    isRunning &&
    session.subagentCanCancel !== false &&
    typeof onStopSubagent === "function";
  const parentId = session.parentSessionId?.trim() || "";
  const canReturn = Boolean(parentId && onReturnToParent);

  return (
    <div
      className={`subagent-instrument-bar is-${statusMeta.tone}`}
      role="region"
      aria-label="子代理运行状态栏"
      data-testid="subagent-instrument-bar"
    >
      <div className="subagent-instrument-left">
        <span className="subagent-instrument-role" title={roleLabel}>
          <Bot size={13} className="subagent-instrument-bot" aria-hidden="true" />
          <span className="subagent-instrument-role-text">{roleLabel}</span>
        </span>
        <span
          className={`subagent-instrument-status is-${statusMeta.tone}`}
          data-testid="subagent-instrument-status"
        >
          <span className="subagent-instrument-dot" aria-hidden="true" />
          <span>{statusMeta.label}</span>
        </span>
        <span
          className="subagent-instrument-metric mono tnum"
          title="已用时长"
          data-testid="subagent-instrument-elapsed"
        >
          <Clock size={11} aria-hidden="true" />
          <span>{elapsedDisplay}</span>
        </span>
        {modelLabel && (
          <span
            className="subagent-instrument-metric mono"
            title={`模型：${modelLabel}`}
            data-testid="subagent-instrument-model"
          >
            <Cpu size={11} aria-hidden="true" />
            <span className="subagent-instrument-model-text">{modelLabel}</span>
          </span>
        )}
        {tokenSummary && (
          <span
            className="subagent-instrument-metric mono tnum"
            title={tokenSummary}
            data-testid="subagent-instrument-tokens"
          >
            {tokenSummary}
          </span>
        )}
      </div>

      <div className="subagent-instrument-actions">
        {canStop && (
          <button
            type="button"
            className="subagent-instrument-stop-btn"
            onClick={() => onStopSubagent!(session.id)}
            data-testid="subagent-instrument-stop-btn"
          >
            <Square size={10} aria-hidden="true" />
            <span>停止子代理</span>
          </button>
        )}
        {canReturn && (
          <button
            type="button"
            className="subagent-instrument-back-btn"
            onClick={() => onReturnToParent!(parentId)}
            title={
              parentSessionTitle
                ? `返回主对话「${parentSessionTitle}」(g p)`
                : "返回主对话 (g p)"
            }
            data-testid="subagent-instrument-back-btn"
          >
            <ArrowLeft size={11} aria-hidden="true" />
            <span>返回主对话</span>
            <kbd className="subagent-instrument-kbd mono">g p</kbd>
          </button>
        )}
      </div>
    </div>
  );
}
