import { useState } from "react";
import {
  AlertCircle,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Gauge,
  Info,
  Loader2,
  RotateCcw,
} from "lucide-react";
import { sanitizeExternalElicitationUrl } from "@metis/protocol/runtime";
import type {
  ActiveCompactionState,
  CompactionRecord,
  MetisNoticeSeverity,
  SystemContextNote,
} from "../bridge/types";

const QUOTA_CODE_RE = /quota|rate.?limit|429|exhausted|credit|limit/i;
const QUOTA_TEXT_RE =
  /配额|额度|限流|速率限制|rate.?limit|quota|too many requests|\b429\b/i;

function trimTrailingZero(formatted: string): string {
  return formatted.endsWith(".0") ? formatted.slice(0, -2) : formatted;
}

export function formatCompactTokenCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) {
    return `${trimTrailingZero((n / 1_000_000).toFixed(1))}M`;
  }
  if (n >= 1_000) {
    if (n >= 100_000) {
      return `${Math.round(n / 1_000)}k`;
    }
    return `${trimTrailingZero((n / 1_000).toFixed(1))}k`;
  }
  return String(Math.round(n));
}

export function formatCompactionHeadline(record: CompactionRecord): string {
  const before = record.beforeTokens;
  const after = record.afterTokens;
  if (
    before !== undefined &&
    after !== undefined &&
    Number.isFinite(before) &&
    Number.isFinite(after) &&
    before > 0 &&
    after >= 0
  ) {
    const beforeLabel = formatCompactTokenCount(before);
    const afterLabel = formatCompactTokenCount(after);
    if (after < before) {
      const savedPct = Math.round(((before - after) / before) * 100);
      return `上下文已压缩 · ${beforeLabel} → ${afterLabel} tok (-${savedPct}%)`;
    }
    return `上下文已压缩 · ${beforeLabel} → ${afterLabel} tok`;
  }
  return "上下文已压缩";
}

export function isQuotaRelatedNotice(note: SystemContextNote): boolean {
  if (note.code && QUOTA_CODE_RE.test(note.code)) return true;
  const text = `${note.title ?? ""} ${note.label} ${note.detail}`;
  return QUOTA_TEXT_RE.test(text);
}

export function CompactionInProgressLine({
  active,
}: {
  active: ActiveCompactionState;
}) {
  const beforeLabel =
    active.beforeTokens !== undefined &&
    Number.isFinite(active.beforeTokens) &&
    active.beforeTokens > 0
      ? ` · ${formatCompactTokenCount(active.beforeTokens)} tok`
      : "";
  return (
    <div
      className="compaction-in-progress"
      role="status"
      aria-live="polite"
      data-testid="compaction-in-progress"
    >
      <Loader2
        size={12}
        className="compaction-in-progress-spinner"
        aria-hidden="true"
      />
      <span>正在压缩上下文…{beforeLabel}</span>
    </div>
  );
}

export function CompactionDivider({
  record,
  defaultSummaryOpen = false,
}: {
  record: CompactionRecord;
  defaultSummaryOpen?: boolean;
}) {
  const [summaryOpen, setSummaryOpen] = useState(defaultSummaryOpen);
  const headline = formatCompactionHeadline(record);
  const summary = record.summary?.trim() || "";

  return (
    <div
      className="compaction-divider-wrap"
      role="separator"
      aria-label={headline}
      data-testid="compaction-divider"
    >
      <div className="compaction-divider-row">
        <span className="compaction-divider-line" aria-hidden="true" />
        <span className="compaction-divider-center">
          <span className="compaction-divider-glyph" aria-hidden="true">
            ✦
          </span>
          <span className="compaction-divider-text mono tnum">{headline}</span>
          {summary && (
            <button
              type="button"
              className="compaction-summary-toggle"
              data-testid="compaction-summary-toggle"
              aria-expanded={summaryOpen}
              onClick={() => setSummaryOpen((prev) => !prev)}
            >
              <span>{summaryOpen ? "收起摘要" : "查看摘要"}</span>
              {summaryOpen ? (
                <ChevronUp size={11} aria-hidden="true" />
              ) : (
                <ChevronDown size={11} aria-hidden="true" />
              )}
            </button>
          )}
        </span>
        <span className="compaction-divider-line" aria-hidden="true" />
      </div>
      {summary && summaryOpen && (
        <div
          className="compaction-summary-body"
          data-testid="compaction-summary-body"
        >
          {summary}
        </div>
      )}
    </div>
  );
}

export interface StreamNoticeCardProps {
  note: SystemContextNote;
  timestamp?: string;
  hasQuotaSlot?: boolean;
  canRetryCommand?: boolean;
  onRetryCommand?: (command: string) => void;
  onOpenQuotaPopover?: () => void;
  onOpenExternalUrl?: (url: string) => void;
}

export function StreamNoticeCard({
  note,
  timestamp,
  hasQuotaSlot = false,
  canRetryCommand = true,
  onRetryCommand,
  onOpenQuotaPopover,
  onOpenExternalUrl,
}: StreamNoticeCardProps) {
  const severity: MetisNoticeSeverity = note.severity ?? "info";
  const urlCheck = note.actionUrl
    ? sanitizeExternalElicitationUrl(note.actionUrl)
    : null;
  const safeActionUrl =
    urlCheck?.safe && urlCheck.url ? urlCheck.url : undefined;
  const showQuotaAction =
    (severity === "warning" || severity === "error") &&
    hasQuotaSlot &&
    isQuotaRelatedNotice(note);
  const retryCmd = note.retryCommand?.trim() || undefined;
  const showActionUrl = Boolean(safeActionUrl && onOpenExternalUrl);
  const hasActions = Boolean(retryCmd || showQuotaAction || showActionUrl);

  const normalizedDetail = note.detail.trim();
  const explicitTitle = note.title?.trim();
  const genericLabel =
    note.label.trim().toLowerCase() === severity ||
    note.label.trim().toLowerCase() === "system" ||
    note.label.trim().toLowerCase() === "notice";
  const heading =
    explicitTitle ||
    (!genericLabel && note.label.trim() && note.label.trim() !== normalizedDetail
      ? note.label.trim()
      : undefined);
  const body =
    normalizedDetail && normalizedDetail !== heading
      ? normalizedDetail
      : !heading
        ? note.label.trim()
        : undefined;

  const handleOpenQuota = () => {
    if (onOpenQuotaPopover) {
      onOpenQuotaPopover();
      return;
    }
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("metis:quota-popover-toggle"));
    }
  };

  return (
    <div
      className={`stream-notice-card severity-${severity}`}
      data-testid="stream-notice-card"
      data-severity={severity}
      role={severity === "error" ? "alert" : "status"}
    >
      <div className="stream-notice-head">
        <span className="stream-notice-head-main">
          {severity === "error" ? (
            <AlertCircle
              size={13}
              className="stream-notice-icon"
              aria-hidden="true"
            />
          ) : severity === "warning" ? (
            <AlertTriangle
              size={13}
              className="stream-notice-icon"
              aria-hidden="true"
            />
          ) : (
            <Info size={13} className="stream-notice-icon" aria-hidden="true" />
          )}
          <span className="stream-notice-title">
            {heading ?? body ?? "系统提示"}
          </span>
          {note.code && (
            <span className="stream-notice-code mono">{note.code}</span>
          )}
        </span>
        {timestamp && (
          <span className="stream-notice-time mono tnum">{timestamp}</span>
        )}
      </div>
      {heading && body && <div className="stream-notice-body">{body}</div>}
      {hasActions && (
        <div className="stream-notice-actions">
          {retryCmd && (
            <button
              type="button"
              className="stream-notice-action-btn"
              data-testid="notice-retry-btn"
              disabled={!canRetryCommand || !onRetryCommand}
              onClick={() => onRetryCommand?.(retryCmd)}
            >
              <RotateCcw size={11} aria-hidden="true" />
              <span>重试 ({retryCmd})</span>
            </button>
          )}
          {showQuotaAction && (
            <button
              type="button"
              className="stream-notice-action-btn"
              data-testid="notice-quota-btn"
              onClick={handleOpenQuota}
            >
              <Gauge size={11} aria-hidden="true" />
              <span>查看配额</span>
            </button>
          )}
          {showActionUrl && safeActionUrl && (
            <button
              type="button"
              className="stream-notice-action-btn"
              data-testid="notice-action-url-btn"
              title={safeActionUrl}
              onClick={() => onOpenExternalUrl?.(safeActionUrl)}
            >
              <ExternalLink size={11} aria-hidden="true" />
              <span>查看详情</span>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
