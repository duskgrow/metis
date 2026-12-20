import { useCallback, useEffect, useRef, useState } from "react";
import { SlidersHorizontal } from "lucide-react";
import type { SessionItem } from "../bridge/types";
import { useRegisterOverlay } from "../keyboard/context";

export interface SessionTelemetryStripProps {
  session: SessionItem;
  activeModelsCount: number;
  showModel?: boolean;
  initialOpenSlot?: StripSlot | null;
  onCompactContext?: () => void;
  onOpenModelSettings?: () => void;
}

type StripSlot = "tok" | "cache" | "context";

function fmtTok(n?: number): string {
  if (n == null || !Number.isFinite(n)) return "—";
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000)
    return `${n >= 100_000 ? Math.round(n / 1_000) : (n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatCostUsd(costUsd: number): string {
  if (!Number.isFinite(costUsd) || costUsd < 0) return "$0.0000";
  return costUsd < 0.01 ? `$${costUsd.toFixed(4)}` : `$${costUsd.toFixed(2)}`;
}

const fmtDurSec = (ms?: number): string =>
  ms == null || !Number.isFinite(ms) ? "—" : `${(ms / 1000).toFixed(1)}s`;

export function SessionTelemetryStrip({
  session,
  activeModelsCount,
  showModel = false,
  initialOpenSlot = null,
  onCompactContext,
  onOpenModelSettings,
}: SessionTelemetryStripProps) {
  const [openSlot, setOpenSlot] = useState<StripSlot | null>(initialOpenSlot);
  useRegisterOverlay(openSlot !== null);
  const stripRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setOpenSlot(null);
  }, [session.id, session.cwd]);

  useEffect(() => {
    if (!openSlot) return;
    const onPointer = (e: MouseEvent) => {
      if (stripRef.current && !stripRef.current.contains(e.target as Node))
        setOpenSlot(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpenSlot(null);
      }
    };
    window.addEventListener("mousedown", onPointer);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onPointer);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [openSlot]);

  const toggle = useCallback((slot: StripSlot) => {
    setOpenSlot((cur) => (cur === slot ? null : slot));
  }, []);

  const t = session.telemetry;
  const hasContextWindow = t.contextWindow != null && t.contextWindow > 0;
  const ctxPct = Math.round(Math.min(100, Math.max(0, t.contextPct)));
  const showCtxPct = hasContextWindow || ctxPct > 0;
  const ctxLevel =
    showCtxPct && ctxPct >= 90
      ? "danger"
      : showCtxPct && ctxPct >= 70
        ? "warn"
        : "normal";
  const ctxColor =
    ctxLevel === "danger"
      ? "var(--metis-status-danger)"
      : ctxLevel === "warn"
        ? "var(--metis-status-working)"
        : "var(--metis-text-muted)";
  const ringDash = Math.round((ctxPct / 100) * 31.4);
  const cacheHit = Math.round(Math.min(100, Math.max(0, t.cacheHitPct)));
  const queuedCount = session.queuedCount ?? 0;

  const totalInputTokens =
    (t.uncachedInputTokens ?? 0) +
    (t.cacheReadTokens ?? 0) +
    (t.cacheWriteTokens ?? 0);
  const outputTokens = t.outputTokens ?? 0;
  const thoughtTokens = t.thoughtTokens;
  const hasThoughtTokens =
    thoughtTokens != null && Number.isFinite(thoughtTokens) && thoughtTokens > 0;
  const hasCostUsd =
    t.costUsd != null && Number.isFinite(t.costUsd) && t.costUsd >= 0;
  const costSummary = hasCostUsd ? formatCostUsd(t.costUsd!) : null;
  const totalTokens = totalInputTokens + outputTokens;
  const showTps =
    t.tokPerSec > 0 ||
    outputTokens > 0 ||
    totalInputTokens > 0 ||
    hasThoughtTokens ||
    hasCostUsd;
  const tokSlotTitle = [
    t.tokPerSec > 0 ? `生成速度 ${t.tokPerSec} TPS` : `累计 ${fmtTok(totalTokens)} tok`,
    costSummary ? `会话费用 ${costSummary}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const showCache =
    t.cacheHitPct > 0 ||
    (t.cacheReadTokens ?? 0) > 0 ||
    (t.cacheWriteTokens ?? 0) > 0 ||
    (t.uncachedInputTokens ?? 0) > 0;
  const hasPhaseTiming = (t.llmMs ?? 0) > 0 || (t.toolMs ?? 0) > 0;
  const activeModelDisplay = session.model
    ? session.effort
      ? `${session.model} · ${session.effort}`
      : session.model
    : (session.effort ?? "—");
  const hasModelBadge = Boolean(showModel && (session.model || session.effort));
  const modelBadgeTitle = [
    session.provider && session.model
      ? `${session.provider} / ${session.model}`
      : session.model,
    session.effort,
  ]
    .filter(Boolean)
    .join(" · ");

  const usedLabel =
    t.contextUsedTokens != null
      ? fmtTok(t.contextUsedTokens)
      : t.contextTokens || "—";
  const windowLabel =
    t.contextWindow != null && t.contextWindow > 0
      ? fmtTok(t.contextWindow)
      : null;
  const ctxSummary =
    t.contextUsedTokens != null && windowLabel
      ? `${usedLabel} / ${windowLabel}`
      : usedLabel;

  const sysTok = t.systemTokens ?? 0,
    toolTok = t.toolsTokens ?? 0,
    msgTok = t.messageTokens ?? 0;
  const sumTok = sysTok + toolTok + msgTok;
  const hasBreakdown = sumTok > 0;
  const denom =
    t.contextWindow && t.contextWindow > 0
      ? Math.max(t.contextWindow, sumTok)
      : sumTok;
  const segSys = hasBreakdown ? (sysTok / denom) * 100 : 0;
  const segTools = hasBreakdown ? (toolTok / denom) * 100 : 0;
  const segMsg = hasBreakdown ? (msgTok / denom) * 100 : 0;

  const hasContextTelemetry =
    ctxPct > 0 ||
    (t.contextUsedTokens ?? 0) > 0 ||
    Boolean(t.contextTokens?.trim()) ||
    hasBreakdown;
  const showContext = hasContextTelemetry || (!session.isDraft && !showModel);
  const showRight = showTps || showCache || showContext;
  const showLeft =
    hasModelBadge ||
    queuedCount > 0 ||
    (activeModelsCount === 0 && Boolean(onOpenModelSettings));

  if (!showLeft && !showRight) {
    return null;
  }

  return (
    <div ref={stripRef} className="sts-wrap">
      <div
        className="session-telemetry-strip"
        data-testid="session-telemetry-strip"
        aria-label="会话用量与性能"
      >
        {showLeft && (
          <div className="sts-left">
            {hasModelBadge && (
              <span
                className="sts-model-badge tnum"
                data-testid="sts-model-badge"
                title={modelBadgeTitle}
              >
                <span className="sts-model-name mono">
                  {session.model ?? "—"}
                </span>
                {session.effort && (
                  <>
                    <span className="sts-sep" aria-hidden="true">
                      ·
                    </span>
                    <span className="sts-effort-chip mono">
                      {session.effort}
                    </span>
                  </>
                )}
              </span>
            )}
            {hasModelBadge && queuedCount > 0 && (
              <span className="sts-sep" aria-hidden="true">
                ·
              </span>
            )}
            {queuedCount > 0 ? (
              <span className="sts-queued-pill tnum">
                <span className="sts-queued-dot" aria-hidden="true" />
                <span>排队 {queuedCount} 条</span>
              </span>
            ) : !hasModelBadge &&
              activeModelsCount === 0 &&
              onOpenModelSettings ? (
              <button
                type="button"
                className="sts-link-btn"
                onClick={onOpenModelSettings}
              >
                <SlidersHorizontal size={11} />
                <span>未配置模型 · 去设置 →</span>
              </button>
            ) : null}
          </div>
        )}

        {showRight && (
          <div className="sts-right" style={{ marginLeft: "auto" }}>
            {showTps && (
              <div className="sb-anchor">
                <button
                  type="button"
                  className={`sts-slot mono ${openSlot === "tok" ? "open" : ""}`}
                  data-testid="sts-slot-tok"
                  title={tokSlotTitle}
                  onClick={() => toggle("tok")}
                  aria-expanded={openSlot === "tok"}
                  aria-label={t.tokPerSec > 0 ? "生成速度详情" : "Token 用量详情"}
                >
                  {t.tokPerSec > 0
                    ? `${t.tokPerSec} TPS`
                    : `${fmtTok(totalTokens)} tok`}
                </button>
                {openSlot === "tok" && (
                  <div
                    className="sb-popover align-right"
                    role="dialog"
                    data-testid="sts-popover-tok"
                    aria-label={t.tokPerSec > 0 ? "生成速度详情" : "Token 用量详情"}
                  >
                    <div className="sb-pop-title">
                      {t.tokPerSec > 0 ? "生成性能与用量" : "Token 用量"}
                    </div>
                    <div className="sb-pop-row">
                      <span>平均速度</span>
                      <span className="sb-pop-meta mono">
                        {t.tokPerSec > 0 ? `${t.tokPerSec} tok/s` : "—"}
                      </span>
                    </div>
                    <div className="sb-pop-row">
                      <span>首字延迟</span>
                      <span className="sb-pop-meta mono">
                        {t.ttftMs != null && t.ttftMs > 0
                          ? `${(t.ttftMs / 1000).toFixed(2)}s`
                          : "—"}
                      </span>
                    </div>
                    {totalInputTokens > 0 && (
                      <div className="sb-pop-row">
                        <span>总输入</span>
                        <span className="sb-pop-meta mono">
                          {fmtTok(totalInputTokens)}
                        </span>
                      </div>
                    )}
                    <div className="sb-pop-row">
                      <span>累计输出</span>
                      <span className="sb-pop-meta mono">
                        {outputTokens > 0 ? fmtTok(outputTokens) : "—"}
                      </span>
                    </div>
                    {hasThoughtTokens && (
                      <div
                        className="sb-pop-row"
                        data-testid="sts-thought-tokens-row"
                      >
                        <span>思考 Token</span>
                        <span className="sb-pop-meta mono tnum">
                          {fmtTok(thoughtTokens)}
                        </span>
                      </div>
                    )}
                    {costSummary && (
                      <div
                        className="sb-pop-row"
                        data-testid="sts-cost-usd-row"
                      >
                        <span>会话费用</span>
                        <span className="sb-pop-meta mono tnum">
                          {costSummary}
                        </span>
                      </div>
                    )}
                    {hasPhaseTiming && (
                      <div className="sb-pop-row">
                        <span>模型 / 工具耗时</span>
                        <span className="sb-pop-meta mono">
                          {fmtDurSec(t.llmMs ?? 0)} / {fmtDurSec(t.toolMs ?? 0)}
                        </span>
                      </div>
                    )}
                    <div className="sb-pop-row">
                      <span>当前模型</span>
                      <span className="sb-pop-meta mono">
                        {activeModelDisplay}
                      </span>
                    </div>
                  </div>
                )}
              </div>
            )}

            {showTps && showCache && (
              <span className="sts-sep" aria-hidden="true">
                ·
              </span>
            )}

            {showCache && (
              <div className="sb-anchor">
                <button
                  type="button"
                  className={`sts-slot mono ${openSlot === "cache" ? "open" : ""}`}
                  onClick={() => toggle("cache")}
                  aria-expanded={openSlot === "cache"}
                  aria-label="提示词缓存详情"
                >
                  缓存 {cacheHit}%
                </button>
                {openSlot === "cache" && (
                  <div
                    className="sb-popover align-right"
                    role="dialog"
                    aria-label="提示词缓存详情"
                  >
                    <div className="sb-pop-title">提示词缓存</div>
                    <div className="sb-pop-row">
                      <span>命中率</span>
                      <span
                        className={`sb-pop-meta mono ${cacheHit >= 80 ? "sts-cache-good" : ""}`}
                      >
                        {cacheHit}%
                      </span>
                    </div>
                    <div className="sb-pop-row">
                      <span>缓存读取</span>
                      <span className="sb-pop-meta mono">
                        {fmtTok(t.cacheReadTokens)}
                      </span>
                    </div>
                    <div className="sb-pop-row">
                      <span>缓存写入</span>
                      <span className="sb-pop-meta mono">
                        {fmtTok(t.cacheWriteTokens)}
                      </span>
                    </div>
                    <div className="sb-pop-row">
                      <span>未命中输入</span>
                      <span className="sb-pop-meta mono">
                        {fmtTok(t.uncachedInputTokens)}
                      </span>
                    </div>
                    <div className="sts-pop-note">
                      命中缓存的输入 Token 可降低延迟与成本
                    </div>
                  </div>
                )}
              </div>
            )}

            {(showTps || showCache) && showContext && (
              <span className="sts-sep" aria-hidden="true">
                ·
              </span>
            )}

            {showContext && (
              <div className="sb-anchor">
                <button
                  type="button"
                  className={`sts-slot mono ${ctxLevel !== "normal" ? `sb-ctx-${ctxLevel}` : ""} ${openSlot === "context" ? "open" : ""}`}
                  onClick={() => toggle("context")}
                  aria-expanded={openSlot === "context"}
                  aria-label={
                    showCtxPct ? `上下文占用 ${ctxPct}%` : `上下文占用 ${usedLabel}`
                  }
                >
                  {showCtxPct ? (
                    <>
                      <svg
                        width="12"
                        height="12"
                        viewBox="0 0 14 14"
                        aria-hidden="true"
                      >
                        <circle
                          cx="7"
                          cy="7"
                          r="5"
                          fill="none"
                          stroke="var(--metis-border-strong)"
                          strokeWidth="1.8"
                        />
                        <circle
                          cx="7"
                          cy="7"
                          r="5"
                          fill="none"
                          stroke={ctxColor}
                          strokeWidth="1.8"
                          strokeDasharray={`${ringDash} 32`}
                          transform="rotate(-90 7 7)"
                        />
                      </svg>
                      <span>{ctxPct}%</span>
                    </>
                  ) : (
                    <span>上下文 {usedLabel}</span>
                  )}
                </button>
                {openSlot === "context" && (
                  <div
                    className="sb-popover align-right"
                    role="dialog"
                    aria-label="上下文占用"
                  >
                    <div className="sb-pop-title">上下文窗口</div>
                    <div className="sb-pop-row">
                      <span>Token 占用</span>
                      <span className="sb-pop-meta mono">
                        {ctxSummary}
                        {showCtxPct && ctxPct > 0 ? ` (${ctxPct}%)` : ""}
                      </span>
                    </div>
                    {(hasBreakdown || showCtxPct) && (
                      <div className="sts-progress-wrap">
                        {hasBreakdown ? (
                          <>
                            <div className="sts-progress-track sts-progress-seg">
                              {segSys > 0 && (
                                <div
                                  className="sts-seg-sys"
                                  style={{ width: `${segSys}%` }}
                                  title={`系统指令 ${fmtTok(sysTok)}`}
                                />
                              )}
                              {segTools > 0 && (
                                <div
                                  className="sts-seg-tools"
                                  style={{ width: `${segTools}%` }}
                                  title={`工具定义 ${fmtTok(toolTok)}`}
                                />
                              )}
                              {segMsg > 0 && (
                                <div
                                  className="sts-seg-msg"
                                  style={{ width: `${segMsg}%` }}
                                  title={`对话记录 ${fmtTok(msgTok)}`}
                                />
                              )}
                            </div>
                            <div className="sts-legend">
                              <span className="sts-legend-item">
                                <i className="sts-dot sts-seg-sys" />
                                系统指令
                              </span>
                              <span className="sts-legend-item">
                                <i className="sts-dot sts-seg-tools" />
                                工具定义
                              </span>
                              <span className="sts-legend-item">
                                <i className="sts-dot sts-seg-msg" />
                                对话记录
                              </span>
                            </div>
                          </>
                        ) : (
                          <div className="sts-progress-track">
                            <div
                              className="sts-progress-fill"
                              style={{ width: `${ctxPct}%`, background: ctxColor }}
                            />
                          </div>
                        )}
                      </div>
                    )}
                    {onCompactContext && (
                      <>
                        <div className="sb-pop-sep" />
                        <button
                          type="button"
                          className="sb-pop-row"
                          onClick={() => {
                            onCompactContext();
                            setOpenSlot(null);
                          }}
                        >
                          <span>压缩上下文 (/compact)</span>
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
