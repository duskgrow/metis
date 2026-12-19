import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ExternalLink,
  Folder,
  GitBranch,
  HelpCircle,
  KeyRound,
  Laptop,
  Layers,
  Loader2,
  Moon,
  RefreshCw,
  Scaling,
  Settings,
  Sun,
} from "lucide-react";
import { useRegisterOverlay } from "../keyboard/context";
import { resolveSessionQuotaSnapshot } from "../bridge/quota-store";
import type {
  HostNode,
  McpServerSummary,
  ProviderQuotaSnapshot,
  SessionItem,
  ThemeMode,
  ThemePreference,
} from "../bridge/types";
import { ProviderGlyph } from "./ProviderGlyph";
import { dispatchOpenEngineAuth } from "./auth-display-utils";
import {
  formatHostStatusFull,
  formatHostStatusShort,
  isHostConnecting,
} from "./host-status-utils";
import {
  formatFreshnessAge,
  formatMeterRemainingForPopover,
  formatQuotaWindowLabel,
  formatResetCountdown,
  isSafeHttpsUrl,
  resolveQuotaPopoverKeyAction,
  resolveQuotaSlotPresentation,
  type QuotaSlotPresentation,
} from "./quota-display-utils";

export interface GlobalStatusBarProps {
  hosts: readonly HostNode[];
  activeHost: HostNode | null;
  activeSession: SessionItem | null;
  inspectorFull?: boolean;
  mcpServers?: readonly McpServerSummary[];
  quotaByNodeSource?: Readonly<Record<string, ProviderQuotaSnapshot>>;
  zoomFactor: number;
  theme: ThemeMode;
  themePreference: ThemePreference;
  pendingChord: string | null;
  escStopHint: boolean;
  nowMs?: number;
  initialOpenSlot?: PopoverSlot | null;
  onSelectHost: (hostId: string) => void;
  onReconnectHost: (hostId: string) => void;
  onResyncHost?: (hostId: string) => void;
  onOpenSettings: () => void;
  onResetZoom: () => void;
  onToggleTheme: () => void;
  onSelectThemePreference: (pref: ThemePreference) => void;
  onOpenShortcuts: () => void;
  onRefreshQuota?: (
    nodeId: string,
    sourceKey: string,
    mode?: "manual" | "auto",
  ) => void;
}

type PopoverSlot = "host" | "mcp" | "quota" | "theme";

const THEME_OPTIONS: readonly [ThemePreference, string][] = [
  ["light", "浅色"],
  ["dark", "深色"],
  ["system", "跟随系统"],
];

const mcpDotClass = (s: McpServerSummary["status"]) =>
  s === "connected" ? "online" : s === "connecting" ? "connecting" : "offline";

function isEditableElement(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    (el as HTMLElement).isContentEditable === true
  );
}

function QuotaSlotIcon({
  presentation,
  engineId,
  providerId,
  sourceKey,
}: {
  presentation: QuotaSlotPresentation;
  engineId?: string;
  providerId?: string;
  sourceKey?: string;
}) {
  if (presentation.mode === "loading") {
    return (
      <Loader2
        size={12}
        className="sb-quota-spin"
        aria-hidden="true"
      />
    );
  }
  if (
    presentation.mode === "auth_required" ||
    presentation.mode === "error"
  ) {
    return <AlertTriangle size={12} aria-hidden="true" />;
  }

  return (
    <ProviderGlyph
      engineId={engineId}
      providerId={providerId}
      sourceKey={sourceKey}
      size={12}
    />
  );
}

function resolveQuotaFallbackNotice(snapshot: ProviderQuotaSnapshot): string {
  if (snapshot.status === "auth_required") {
    return "当前引擎尚未完成登录，请完成登录后刷新配额。";
  }
  if (snapshot.status === "ineligible") {
    return "当前账号暂不适用固定窗口配额。";
  }
  if (snapshot.status === "degraded") {
    return "配额刷新受限，暂无法获取最新数据。";
  }
  return "暂无法获取配额数据。";
}

export function GlobalStatusBar({
  hosts,
  activeHost,
  activeSession,
  inspectorFull = false,
  mcpServers,
  quotaByNodeSource,
  zoomFactor,
  theme,
  themePreference,
  pendingChord,
  escStopHint,
  nowMs: nowMsProp,
  initialOpenSlot = null,
  onSelectHost,
  onReconnectHost,
  onResyncHost,
  onOpenSettings,
  onResetZoom,
  onToggleTheme,
  onSelectThemePreference,
  onOpenShortcuts,
  onRefreshQuota,
}: GlobalStatusBarProps) {
  const [openSlot, setOpenSlot] = useState<PopoverSlot | null>(initialOpenSlot);
  const [liveNowMs, setLiveNowMs] = useState<number>(() => Date.now());
  useRegisterOverlay(openSlot !== null);
  const barRef = useRef<HTMLElement | null>(null);
  const quotaTriggerRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const effectiveNowMs = nowMsProp ?? liveNowMs;

  const activeQuota = resolveSessionQuotaSnapshot(
    activeSession,
    quotaByNodeSource,
  );
  const quotaHost = activeSession
    ? (hosts.find((h) => h.id === activeSession.hostId) ?? activeHost)
    : activeHost;
  const isQuotaHostRemote = Boolean(
    quotaHost ? !quotaHost.isLocal : activeSession?.isRemote,
  );
  const isQuotaHostOffline = Boolean(quotaHost && quotaHost.status !== "online");
  const quotaPresentation =
    activeSession && activeQuota
      ? resolveQuotaSlotPresentation(
          activeQuota.snapshot,
          activeSession.model,
          { hostOffline: isQuotaHostOffline, nowMs: effectiveNowMs },
        )
      : null;

  const canRefreshQuota = Boolean(
    activeSession &&
      activeQuota &&
      onRefreshQuota &&
      !activeQuota.snapshot.refreshing &&
      !isQuotaHostOffline,
  );

  const closeQuotaPopover = useCallback((restoreFocus: boolean) => {
    setOpenSlot((cur) => (cur === "quota" ? null : cur));
    if (restoreFocus) {
      const target = previousFocusRef.current ?? quotaTriggerRef.current;
      previousFocusRef.current = null;
      if (target && typeof target.focus === "function") {
        target.focus({ preventScroll: true });
      }
    } else {
      previousFocusRef.current = null;
    }
  }, []);

  const toggle = useCallback((slot: PopoverSlot) => {
    setOpenSlot((cur) => {
      if (cur === slot) {
        previousFocusRef.current = null;
        return null;
      }
      if (slot === "quota" && typeof document !== "undefined") {
        previousFocusRef.current =
          document.activeElement instanceof HTMLElement
            ? document.activeElement
            : null;
      }
      return slot;
    });
  }, []);

  useEffect(() => {
    if (openSlot === "quota" && (!activeSession || !activeQuota)) {
      setOpenSlot(null);
      previousFocusRef.current = null;
    }
  }, [activeQuota, activeSession, openSlot]);

  useEffect(() => {
    if (nowMsProp !== undefined) return;
    if (
      openSlot !== "quota" &&
      !(quotaPresentation && quotaPresentation.countdown)
    ) {
      return;
    }
    setLiveNowMs(Date.now());
    const id = window.setInterval(() => setLiveNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [nowMsProp, openSlot, quotaPresentation?.countdown]);

  useEffect(() => {
    const onToggleQuota = () => {
      if (!activeSession || !activeQuota) return;
      toggle("quota");
    };
    window.addEventListener("metis:quota-popover-toggle", onToggleQuota);
    return () =>
      window.removeEventListener("metis:quota-popover-toggle", onToggleQuota);
  }, [activeQuota, activeSession, toggle]);

  useEffect(() => {
    if (!openSlot) return;
    const onPointer = (e: MouseEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) {
        setOpenSlot(null);
        previousFocusRef.current = null;
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (openSlot === "quota") {
        const action = resolveQuotaPopoverKeyAction(e, {
          isEditableTarget: isEditableElement(document.activeElement),
          canRefresh: Boolean(activeSession && activeQuota && canRefreshQuota),
        });
        if (action === "close") {
          e.preventDefault();
          e.stopPropagation();
          closeQuotaPopover(true);
        } else if (action === "refresh" && activeSession && activeQuota) {
          e.preventDefault();
          e.stopPropagation();
          onRefreshQuota?.(
            activeSession.hostId,
            activeQuota.sourceKey,
            "manual",
          );
        }
        return;
      }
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
  }, [
    activeQuota,
    activeSession,
    canRefreshQuota,
    closeQuotaPopover,
    onRefreshQuota,
    openSlot,
  ]);
  const visibleHosts = hosts.filter((h) => h.lifecycle !== "hidden");
  const alertHosts = visibleHosts.filter((h) => h.lifecycle !== "discovered");
  const alertHost =
    alertHosts.find((h) => h.status === "offline") ??
    alertHosts.find((h) => h.status === "degraded") ??
    null;
  const connectingHost = !alertHost
    ? (alertHosts.find((h) => isHostConnecting(h.status)) ?? null)
    : null;
  const isInitialBootHost = !alertHost && !connectingHost && visibleHosts.length === 0;
  const hostClass = alertHost
    ? alertHost.status === "offline"
      ? "sb-host-offline"
      : "sb-host-degraded"
    : connectingHost || isInitialBootHost
      ? "sb-host-connecting"
      : "";
  const isRemoteHealthy = Boolean(
    !alertHost &&
      !connectingHost &&
      !isInitialBootHost &&
      visibleHosts.length > 1 &&
      activeHost &&
      !activeHost.isLocal,
  );
  const isQuietLocal =
    !alertHost && !connectingHost && !isInitialBootHost && !isRemoteHealthy;
  const hostTooltip = alertHost
    ? `${alertHost.name} · ${formatHostStatusFull(alertHost.status)}`
    : connectingHost
      ? `${connectingHost.name} · ${formatHostStatusFull(connectingHost.status)}`
      : isInitialBootHost
        ? "正在启动并连接节点…"
        : visibleHosts.length > 1 && isQuietLocal
          ? `${activeHost?.name ?? "本机"} · 在线（共 ${visibleHosts.length} 个节点）`
          : `${activeHost?.name ?? "本机"} · 在线`;

  const branchName = activeSession?.branch?.trim() ?? "";
  const hasBranch = branchName.length > 0;

  const mcpCount = mcpServers
    ? mcpServers.length
    : (activeSession?.telemetry.mcpConnected ?? 0);
  const jobsCount = activeSession?.telemetry.backgroundJobs ?? 0;
  const zoomPct = Math.round(zoomFactor * 100);

  return (
    <footer ref={barRef} className="global-statusbar" aria-label="全局状态栏">
      <div className="sb-left">
        <div className="sb-anchor">
          <button
            type="button"
            className={`sb-slot ${hostClass} ${isQuietLocal ? "sb-slot-host-quiet" : ""} ${openSlot === "host" ? "open" : ""}`}
            onClick={() => toggle("host")}
            aria-expanded={openSlot === "host"}
            aria-label="节点健康状态"
            title={hostTooltip}
          >
            {alertHost ? (
              <>
                <AlertTriangle size={12} />
                <span className="sb-truncate">
                  {alertHost.name} · {formatHostStatusShort(alertHost.status)}
                </span>
              </>
            ) : connectingHost ? (
              <>
                <span className="sb-dot connecting" />
                <span className="sb-truncate">
                  {connectingHost.name} ·{" "}
                  {formatHostStatusShort(connectingHost.status)}
                </span>
              </>
            ) : isInitialBootHost ? (
              <>
                <span className="sb-dot connecting" />
                <span className="sb-truncate">正在连接…</span>
              </>
            ) : isRemoteHealthy && activeHost ? (
              <>
                <span className="sb-dot online" />
                <span className="sb-truncate sb-host-remote-name">
                  {activeHost.name}
                </span>
              </>
            ) : (
              <>
                <span className="sb-dot online" />
                <Laptop size={12} className="sb-host-icon" />
              </>
            )}
          </button>
          {openSlot === "host" && (
            <div
              className="sb-popover sb-host-popover"
              role="dialog"
              aria-label="节点列表"
            >
              <div className="sb-pop-title">节点连接</div>
              {visibleHosts.map((h) => (
                <div
                  key={h.id}
                  className={`sb-pop-row ${activeHost?.id === h.id ? "active" : ""}`}
                >
                  <button
                    type="button"
                    className="sb-pop-inline"
                    style={{ flex: 1 }}
                    onClick={() => {
                      onSelectHost(h.id);
                      setOpenSlot(null);
                    }}
                  >
                    <span
                      className={`sb-dot ${isHostConnecting(h.status) ? "connecting" : h.status}`}
                    />
                    <span className="sb-truncate">{h.name}</span>
                  </button>
                  <span className="sb-pop-actions">
                    {h.status === "online" ? (
                      <>
                        <button
                          type="button"
                          className="sb-pop-action sb-pop-action-subtle"
                          data-testid={`sb-host-resync-${h.id}`}
                          onClick={() => {
                            (onResyncHost ?? onReconnectHost)(h.id);
                            setOpenSlot(null);
                          }}
                        >
                          <RefreshCw size={10} />
                          重新同步
                        </button>
                        <button
                          type="button"
                          className="sb-pop-action sb-pop-action-subtle"
                          data-testid={`sb-host-reconnect-${h.id}`}
                          onClick={() => {
                            onReconnectHost(h.id);
                            setOpenSlot(null);
                          }}
                        >
                          重连
                        </button>
                      </>
                    ) : (
                      <>
                        {isHostConnecting(h.status) && (
                          <span className="sb-pop-status">
                            {formatHostStatusShort(h.status)}
                          </span>
                        )}
                        <button
                          type="button"
                          className="sb-pop-action"
                          data-testid={`sb-host-reconnect-${h.id}`}
                          onClick={() => {
                            onReconnectHost(h.id);
                            setOpenSlot(null);
                          }}
                        >
                          <RefreshCw size={10} />
                          立即重连
                        </button>
                      </>
                    )}
                  </span>
                </div>
              ))}
              <div className="sb-pop-sep" />
              <button
                type="button"
                className="sb-pop-row"
                onClick={() => {
                  onOpenSettings();
                  setOpenSlot(null);
                }}
              >
                <span className="sb-pop-inline">
                  <Settings size={12} />
                  节点设置
                </span>
              </button>
            </div>
          )}
        </div>

        {inspectorFull && activeSession && (
          <span
            className="sb-slot-readonly"
            title={
              hasBranch
                ? `${activeSession.project} · ${branchName}`
                : activeSession.project
            }
            data-testid="sb-readonly-workspace"
          >
            {hasBranch ? (
              <GitBranch size={11} className="sb-slot-lead-icon" />
            ) : (
              <Folder size={11} className="sb-slot-lead-icon" />
            )}
            <span className="sb-readonly-project">{activeSession.project}</span>
          </span>
        )}

        {(mcpCount > 0 || jobsCount > 0) && (
          <div className="sb-anchor sb-shed-1">
            <button
              type="button"
              className={`sb-slot ${openSlot === "mcp" ? "open" : ""}`}
              onClick={() => toggle("mcp")}
              aria-expanded={openSlot === "mcp"}
            >
              <Layers size={11} />
              <span>
                MCP {mcpCount}
                {jobsCount > 0 ? ` · 任务 ${jobsCount}` : ""}
              </span>
            </button>
            {openSlot === "mcp" && (
              <div
                className="sb-popover"
                role="dialog"
                aria-label="MCP 与后台任务"
              >
                <div className="sb-pop-title">MCP 服务 ({mcpCount})</div>
                {mcpServers?.length ? (
                  mcpServers.map((s) => (
                    <div key={s.name} className="sb-pop-row">
                      <span className="sb-pop-inline">
                        <span className={`sb-dot ${mcpDotClass(s.status)}`} />
                        <span className="sb-truncate">{s.name}</span>
                      </span>
                      {s.toolsCount !== undefined && (
                        <span className="sb-pop-meta sb-pop-nowrap">
                          {s.toolsCount} 个工具
                        </span>
                      )}
                    </div>
                  ))
                ) : (
                  <div className="sb-pop-row">
                    <span className="sb-pop-label">已连接服务</span>
                    <span className="sb-pop-meta sb-pop-nowrap">
                      {mcpCount}
                    </span>
                  </div>
                )}
                {jobsCount > 0 && (
                  <>
                    <div className="sb-pop-sep" />
                    <div className="sb-pop-row">
                      <span className="sb-pop-label">后台任务</span>
                      <span className="sb-pop-meta sb-pop-nowrap">
                        {jobsCount} 运行中
                      </span>
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="sb-center" role="status" aria-live="polite">
        {escStopHint ? (
          <span className="sb-hint sb-hint-stop">再按一次 Esc 停止</span>
        ) : pendingChord ? (
          <span className="sb-hint">{pendingChord.toUpperCase()} …</span>
        ) : null}
      </div>

      <div className="sb-right">
        {activeSession && activeQuota && quotaPresentation && (() => {
          const snap = activeQuota.snapshot;
          const displayName =
            snap.displayName || snap.engineId || activeQuota.sourceKey;
          const toneClass =
            quotaPresentation.mode === "danger"
              ? "sb-quota-danger"
              : quotaPresentation.mode === "warning" ||
                  quotaPresentation.mode === "error" ||
                  quotaPresentation.mode === "auth_required"
                ? "sb-quota-warning"
                : "";
          const staleClass =
            quotaPresentation.stale &&
            (quotaPresentation.mode === "ready" ||
              quotaPresentation.mode === "warning" ||
              quotaPresentation.mode === "danger")
              ? "sb-quota-stale"
              : "";
          const slotTitleParts = [
            `${displayName} 配额`,
            quotaPresentation.matched?.pool.label,
            quotaPresentation.label,
            quotaPresentation.countdown
              ? `${quotaPresentation.countdown} 后重置`
              : null,
            isQuotaHostOffline
              ? "主机离线 · 缓存"
              : snap.status === "degraded"
                ? "刷新受限 · 缓存"
                : null,
          ].filter(Boolean);
          const freshnessAge = formatFreshnessAge(
            snap.capturedAtMs ?? snap.fetchedAt,
            effectiveNowMs,
          );
          const footerText = isQuotaHostOffline
            ? `主机离线 · 更新于 ${freshnessAge} · 仅展示当前主机配额`
            : snap.status === "degraded"
              ? `刷新受限 · 更新于 ${freshnessAge} · 仅展示当前主机配额`
              : `更新于 ${freshnessAge} · 仅展示当前主机配额`;
          const showErrorOrEmptyNotice =
            quotaPresentation.orderedPools.length === 0 ||
            Boolean(snap.errorMessage) ||
            snap.status === "auth_required";
          const safeVerificationUrl = isSafeHttpsUrl(snap.verificationUrl)
            ? snap.verificationUrl!.trim()
            : null;
          const authEngineId =
            snap.engineId?.trim() ||
            (activeQuota.sourceKey.startsWith("acp:")
              ? activeQuota.sourceKey.slice("acp:".length).trim()
              : "");
          const showLoginAction =
            snap.status === "auth_required" && authEngineId.length > 0;

          return (
            <>
              <div
                className={`sb-anchor ${quotaPresentation.shedClass}`.trim()}
                data-testid="sb-quota-anchor"
              >
                <button
                  ref={quotaTriggerRef}
                  type="button"
                  className={`sb-slot sb-quota-slot mono ${toneClass} ${staleClass} ${openSlot === "quota" ? "open" : ""}`.trim()}
                  onClick={() => toggle("quota")}
                  aria-expanded={openSlot === "quota"}
                  aria-label={`${displayName} 配额 ${quotaPresentation.label}`}
                  title={`${slotTitleParts.join(" · ")} (g q)`}
                  data-testid="sb-quota-slot"
                  data-quota-mode={quotaPresentation.mode}
                >
                  <QuotaSlotIcon
                    presentation={quotaPresentation}
                    engineId={snap.engineId}
                    providerId={activeSession.provider}
                    sourceKey={activeQuota.sourceKey}
                  />
                  <span className="sb-quota-value">{quotaPresentation.label}</span>
                  {quotaPresentation.countdown && (
                    <span className="sb-quota-countdown">
                      {" "}
                      · {quotaPresentation.countdown}
                    </span>
                  )}
                </button>
                {openSlot === "quota" && (
                  <div
                    className="sb-popover align-right sb-quota-popover"
                    role="dialog"
                    aria-label="引擎配额详情"
                    data-testid="sb-quota-popover"
                  >
                    <div className="sb-quota-head">
                      <div className="sb-quota-head-title">
                        <ProviderGlyph
                          engineId={snap.engineId}
                          providerId={activeSession.provider}
                          sourceKey={activeQuota.sourceKey}
                          size={12}
                          className="sb-quota-head-glyph"
                        />
                        <span className="sb-quota-provider sb-truncate">
                          {displayName}
                        </span>
                      {isQuotaHostRemote && quotaHost?.name && (
                        <span
                          className="sb-quota-host sb-truncate"
                          data-testid="sb-quota-remote-host"
                        >
                          · {quotaHost.name}
                        </span>
                      )}
                      {snap.tier?.name && (
                        <span className="sb-quota-tier">
                          ({snap.tier.name})
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      className="sb-quota-refresh-btn"
                      aria-label="刷新配额 (r)"
                      title="刷新配额 (r)"
                      disabled={!canRefreshQuota}
                      data-testid="sb-quota-refresh-btn"
                      onClick={() =>
                        onRefreshQuota?.(
                          activeSession.hostId,
                          activeQuota.sourceKey,
                          "manual",
                        )
                      }
                    >
                      <RefreshCw
                        size={12}
                        className={snap.refreshing ? "sb-quota-spin" : undefined}
                        aria-hidden="true"
                      />
                    </button>
                  </div>

                  {quotaPresentation.orderedPools.length > 0 && (
                    <div className="sb-quota-pools">
                      {quotaPresentation.orderedPools.map((pool) => {
                        const isMatched =
                          quotaPresentation.matched?.pool.poolId ===
                          pool.poolId;
                        const safePoolUrl = isSafeHttpsUrl(pool.url)
                          ? pool.url!.trim()
                          : null;
                        return (
                          <div
                            key={pool.poolId}
                            className={`sb-quota-pool ${isMatched ? "active" : ""}`}
                            data-testid="sb-quota-pool"
                            data-pool-id={pool.poolId}
                            data-active-pool={isMatched ? "true" : "false"}
                          >
                            <div className="sb-quota-pool-head">
                              <span className="sb-quota-pool-name">
                                {pool.label ?? pool.poolId}
                              </span>
                              {isMatched && (
                                <span className="sb-quota-current-pill">
                                  当前
                                </span>
                              )}
                            </div>

                            {pool.informational ? (
                              <div className="sb-quota-info-body">
                                <p className="sb-quota-info-desc">
                                  {pool.description ||
                                    "当前计划不适用固定窗口配额。"}
                                </p>
                                {safePoolUrl && (
                                  <a
                                    href={safePoolUrl}
                                    target="_blank"
                                    rel="noreferrer noopener"
                                    className="sb-quota-link"
                                  >
                                    <span>查看说明</span>
                                    <ExternalLink size={10} aria-hidden="true" />
                                  </a>
                                )}
                              </div>
                            ) : pool.meters.length === 0 ? (
                              <div className="sb-quota-empty-meter">
                                配额不可用
                              </div>
                            ) : (
                              <div className="sb-quota-meters">
                                {pool.meters.map((meter) => {
                                  const meterView =
                                    formatMeterRemainingForPopover(meter);
                                  const windowLabel =
                                    formatQuotaWindowLabel(meter.window) ||
                                    meter.label ||
                                    meter.meterId;
                                  const resetText = formatResetCountdown(
                                    meter.resetsAt,
                                    effectiveNowMs,
                                    "popover",
                                  );
                                  return (
                                    <div
                                      key={meter.meterId}
                                      className="sb-quota-meter"
                                    >
                                      <div className="sb-quota-meter-row">
                                        <span className="sb-quota-meter-window">
                                          {windowLabel}
                                        </span>
                                        <span className="sb-quota-meter-val mono">
                                          {meterView.text}
                                        </span>
                                        {resetText && (
                                          <span className="sb-quota-meter-reset">
                                            {resetText}
                                          </span>
                                        )}
                                      </div>
                                      {!meterView.unavailable &&
                                        meterView.pct !== undefined &&
                                        meterView.barTone !== null && (
                                          <div
                                            className="sb-quota-bar-track"
                                            aria-hidden="true"
                                          >
                                            <div
                                              className={`sb-quota-bar-fill tone-${meterView.barTone}`}
                                              style={{
                                                width: `${Math.max(0, Math.min(100, meterView.pct))}%`,
                                              }}
                                            />
                                          </div>
                                        )}
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {showErrorOrEmptyNotice && (
                    <div
                      className="sb-quota-notice"
                      data-testid="sb-quota-notice"
                    >
                      <div className="sb-quota-notice-text">
                        {snap.errorMessage || resolveQuotaFallbackNotice(snap)}
                      </div>
                      <div className="sb-quota-notice-actions">
                        {showLoginAction && (
                          <button
                            type="button"
                            className="sb-pop-action sb-pop-action-primary"
                            disabled={isQuotaHostOffline}
                            data-testid="sb-quota-login-btn"
                            title={
                              isQuotaHostOffline
                                ? "主机离线，重连后可前往登录"
                                : `前往 ${displayName} 登录`
                            }
                            onClick={() => {
                              closeQuotaPopover(false);
                              dispatchOpenEngineAuth(
                                activeSession.hostId,
                                authEngineId,
                              );
                            }}
                          >
                            <KeyRound size={10} aria-hidden="true" />
                            <span>立即登录</span>
                          </button>
                        )}
                        <button
                          type="button"
                          className="sb-pop-action"
                          disabled={!canRefreshQuota}
                          onClick={() =>
                            onRefreshQuota?.(
                              activeSession.hostId,
                              activeQuota.sourceKey,
                              "manual",
                            )
                          }
                        >
                          <RefreshCw
                            size={10}
                            className={
                              snap.refreshing ? "sb-quota-spin" : undefined
                            }
                            aria-hidden="true"
                          />
                          <span>重试 (r)</span>
                        </button>
                        {safeVerificationUrl && (
                          <a
                            href={safeVerificationUrl}
                            target="_blank"
                            rel="noreferrer noopener"
                            className="sb-pop-action sb-quota-ext-link"
                          >
                            <span>查看说明</span>
                            <ExternalLink size={10} aria-hidden="true" />
                          </a>
                        )}
                      </div>
                    </div>
                  )}

                  <div
                    className={`sb-quota-footer ${isQuotaHostOffline || snap.status === "degraded" ? "sb-quota-footer-warn" : ""}`.trim()}
                    data-testid="sb-quota-footer"
                  >
                    {footerText}
                  </div>
                  </div>
                )}
              </div>
              <span
                className={`sb-divider ${quotaPresentation.shedClass}`.trim()}
                aria-hidden="true"
                data-testid="sb-quota-divider"
              />
            </>
          );
        })()}

        {zoomPct !== 100 && (
          <button
            type="button"
            className="sb-slot mono sb-zoom sb-zoom-badge"
            onClick={onResetZoom}
            aria-label={`界面缩放 ${zoomPct}% · 点击重置为 100%`}
            title={`界面缩放 ${zoomPct}% · 点击重置为 100%`}
            data-testid="sb-zoom-slot"
          >
            <Scaling size={11} strokeWidth={1.75} aria-hidden="true" />
            <span>{zoomPct}%</span>
          </button>
        )}

        <div className="sb-anchor">
          <button
            type="button"
            className={`sb-slot sb-slot-icon ${openSlot === "theme" ? "open" : ""}`}
            onClick={onToggleTheme}
            onContextMenu={(e) => {
              e.preventDefault();
              toggle("theme");
            }}
            aria-label="切换明暗主题"
            title="点击切换主题，右键选择跟随系统"
          >
            {theme === "dark" ? <Sun size={12} /> : <Moon size={12} />}
          </button>
          {openSlot === "theme" && (
            <div
              className="sb-popover align-right"
              role="menu"
              aria-label="主题偏好"
            >
              <div className="sb-pop-title">外观主题</div>
              {THEME_OPTIONS.map(([pref, label]) => (
                <button
                  key={pref}
                  type="button"
                  className={`sb-pop-row ${themePreference === pref ? "active" : ""}`}
                  onClick={() => {
                    onSelectThemePreference(pref);
                    setOpenSlot(null);
                  }}
                >
                  <span className="sb-pop-label">{label}</span>
                  {themePreference === pref && <Check size={12} />}
                </button>
              ))}
            </div>
          )}
        </div>

        <button
          type="button"
          className="sb-slot sb-slot-icon"
          onClick={onOpenShortcuts}
          aria-label="快捷键"
          title="快捷键 (?)"
        >
          <HelpCircle size={12} />
        </button>
      </div>
    </footer>
  );
}
