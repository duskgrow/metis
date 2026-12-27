import {
  ArrowLeft,
  Bot,
  ChevronLeft,
  ChevronRight,
  Clock,
  Cpu,
  Square,
} from "lucide-react";
import {
  formatCompactTokenCount,
  formatDurationMs,
  type SubagentPresentationTone,
} from "@metis/client-core/presentation";
import { deriveDesktopSubagentPresentation } from "../bridge/subagent-presentation";
import type { SessionItem } from "../bridge/types";
import { useLiveElapsedMs } from "./useLiveElapsedMs";

export interface SubagentInstrumentBarProps {
  readonly session: SessionItem;
  readonly parentSessionTitle?: string;
  readonly siblingSubagents?: readonly SessionItem[];
  readonly onSelectSibling?: (sessionId: string) => void;
  readonly returnLabel?: string;
  readonly returnTitle?: string;
  readonly onStopSubagent?: (sessionId: string) => void;
  readonly onReturnToParent?: (parentSessionId: string) => void;
  readonly now?: () => number;
}

export function resolveSubagentStatusMeta(session: SessionItem): {
  readonly tone: SubagentPresentationTone;
  readonly label: string;
} {
  const pres = deriveDesktopSubagentPresentation({ session });
  return { tone: pres.tone, label: pres.label };
}

export function computeSubagentElapsedMs(
  session: SessionItem,
  nowMs: number,
  fallbackStartedAtMs?: number,
): number {
  const pres = deriveDesktopSubagentPresentation({ session, nowMs });
  if (pres.elapsedMs > 0) {
    return pres.elapsedMs;
  }
  if (pres.isActive && fallbackStartedAtMs !== undefined) {
    return Math.max(0, Math.round(nowMs - fallbackStartedAtMs));
  }
  return 0;
}

export function SubagentInstrumentBar({
  session,
  parentSessionTitle,
  siblingSubagents,
  onSelectSibling,
  returnLabel,
  returnTitle,
  onStopSubagent,
  onReturnToParent,
  now = Date.now,
}: SubagentInstrumentBarProps) {
  const pres = deriveDesktopSubagentPresentation({ session, nowMs: now() });
  const liveElapsedMs = useLiveElapsedMs({
    active: pres.isActive,
    startedAtMs: pres.startedAtMs,
    settledMs: pres.isActive ? pres.settledBaseMs : pres.elapsedMs,
    minElapsedMs: pres.minElapsedMs,
    cadence: "second",
    now,
  });

  const roleLabel =
    session.subagentLabel?.trim() ||
    session.subagentName?.trim() ||
    session.title?.trim() ||
    "子代理";

  const elapsedDisplay =
    liveElapsedMs > 0
      ? formatDurationMs(liveElapsedMs, {
          variant: "compact",
          live: pres.isActive,
        })
      : pres.fallbackElapsedLabel || (pres.isActive ? "0s" : "—");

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
    ? `输入 ${formatCompactTokenCount(inputTokens)} / 输出 ${formatCompactTokenCount(outputTokens)}`
    : t.contextTokens?.trim()
      ? `上下文 ${t.contextTokens.trim()}`
      : "";

  const canStop =
    pres.isActive &&
    session.subagentCanCancel !== false &&
    typeof onStopSubagent === "function";
  const parentId = session.parentSessionId?.trim() || "";
  const canReturn = Boolean(onReturnToParent && (parentId || returnLabel));
  const resolvedReturnLabel = returnLabel ?? "返回父会话";
  const resolvedReturnTitle =
    returnTitle ??
    (parentSessionTitle
      ? `返回父会话「${parentSessionTitle}」(g p)`
      : returnLabel
        ? `${returnLabel} (Ctrl+O)`
        : "返回父会话 (g p)");

  const siblingCount = siblingSubagents?.length ?? 0;
  const siblingIndex =
    siblingSubagents && siblingCount > 1
      ? siblingSubagents.findIndex((s) => s.id === session.id)
      : -1;
  const showSiblingStepper =
    siblingIndex >= 0 && siblingCount > 1 && typeof onSelectSibling === "function";
  const prevSibling = showSiblingStepper
    ? siblingSubagents![(siblingIndex - 1 + siblingCount) % siblingCount]
    : undefined;
  const nextSibling = showSiblingStepper
    ? siblingSubagents![(siblingIndex + 1) % siblingCount]
    : undefined;

  return (
    <div
      className={`subagent-instrument-bar is-${pres.tone}`}
      role="region"
      aria-label="子代理运行状态栏"
      data-testid="subagent-instrument-bar"
      data-subagent-tone={pres.tone}
    >
      <div className="subagent-instrument-left">
        <span className="subagent-instrument-role" title={roleLabel}>
          <Bot size={13} className="subagent-instrument-bot" aria-hidden="true" />
          <span className="subagent-instrument-role-text">{roleLabel}</span>
        </span>
        <span
          className={`subagent-instrument-status is-${pres.tone}`}
          data-testid="subagent-instrument-status"
        >
          <span className="subagent-instrument-dot" aria-hidden="true" />
          <span>{pres.label}</span>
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
        {showSiblingStepper && prevSibling && nextSibling && (
          <div
            className="subagent-sibling-stepper"
            role="group"
            aria-label="同级子代理切换"
            data-testid="subagent-sibling-stepper"
          >
            <button
              type="button"
              className="subagent-stepper-btn"
              onClick={() => onSelectSibling!(prevSibling.id)}
              aria-label="上一个同级子代理 ([ s)"
              title={`上一个子代理：${prevSibling.subagentLabel || prevSibling.title} ([ s)`}
              data-testid="subagent-sibling-prev"
            >
              <ChevronLeft size={12} aria-hidden="true" />
              <kbd className="subagent-instrument-kbd mono">[s</kbd>
            </button>
            <span
              className="subagent-stepper-pos mono tnum"
              data-testid="subagent-sibling-pos"
            >
              {siblingIndex + 1}/{siblingCount}
            </span>
            <button
              type="button"
              className="subagent-stepper-btn"
              onClick={() => onSelectSibling!(nextSibling.id)}
              aria-label="下一个同级子代理 (] s)"
              title={`下一个子代理：${nextSibling.subagentLabel || nextSibling.title} (] s)`}
              data-testid="subagent-sibling-next"
            >
              <kbd className="subagent-instrument-kbd mono">]s</kbd>
              <ChevronRight size={12} aria-hidden="true" />
            </button>
          </div>
        )}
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
            title={resolvedReturnTitle}
            data-testid="subagent-instrument-back-btn"
          >
            <ArrowLeft size={11} aria-hidden="true" />
            <span>{resolvedReturnLabel}</span>
            <kbd className="subagent-instrument-kbd mono">
              {returnLabel ? "⌃O" : "g p"}
            </kbd>
          </button>
        )}
      </div>
    </div>
  );
}
