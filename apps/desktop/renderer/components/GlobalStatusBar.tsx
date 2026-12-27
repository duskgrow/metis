import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  ExternalLink,
  Folder,
  GitBranch,
  HelpCircle,
  KeyRound,
  Layers,
  Loader2,
  Moon,
  RefreshCw,
  Scaling,
  Settings,
  Sun,
} from "lucide-react";
import { useRegisterOverlay } from "../keyboard/context";
import {
  resolveResidentQuotaEntries,
  resolveSessionQuotaSnapshot,
  type ResidentQuotaEntry,
} from "../bridge/quota-store";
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
  hasMeasurableQuotaCache,
  isQuotaModeUrgent,
  isSafeHttpsUrl,
  resolveHighestUrgencyQuotaMode,
  resolveQuotaPopoverKeyAction,
  resolveQuotaSlotPresentation,
  type QuotaSlotPresentation,
} from "./quota-display-utils";

export interface GlobalStatusBarProps {
  hosts: readonly HostNode[];
  activeHost: HostNode | null;
  activeSession: SessionItem | null;
  /** Optional full session list so resident quota surfaces busy remote hosts' low-quota alerts. */
  sessions?: readonly SessionItem[];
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

interface ResolvedQuotaItem {
  readonly key: string;
  readonly entry: ResidentQuotaEntry;
  readonly host: HostNode | null;
  readonly isRemoteHost: boolean;
  readonly isHostOffline: boolean;
  readonly isActiveSessionSource: boolean;
  readonly providerId?: string;
  readonly presentation: QuotaSlotPresentation;
  readonly canRefresh: boolean;
}

const MAX_INLINE_QUOTA_BADGES = 3;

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

function shouldIncludeActiveSessionFallbackQuota(
  snapshot: ProviderQuotaSnapshot,
): boolean {
  if (snapshot.status === "auth_required" || snapshot.status === "ineligible") {
    return true;
  }
  if (snapshot.refreshing && snapshot.pools.length === 0) {
    return true;
  }
  if (hasMeasurableQuotaCache(snapshot)) {
    return true;
  }
  if (snapshot.pools.some((p) => p.informational || p.meters.length > 0)) {
    return true;
  }
  if (
    snapshot.status === "degraded" ||
    Boolean(snapshot.errorCode) ||
    Boolean(snapshot.errorMessage)
  ) {
    return true;
  }
  return false;
}

export function GlobalStatusBar({
  hosts,
  activeHost,
  activeSession,
  sessions,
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

  const effectiveSessions = useMemo(
    () => sessions ?? (activeSession ? [activeSession] : []),
    [activeSession, sessions],
  );

  const activeSessionQuota = useMemo(
    () => resolveSessionQuotaSnapshot(activeSession, quotaByNodeSource),
    [activeSession, quotaByNodeSource],
  );

  const resolvedQuotaItems = useMemo<readonly ResolvedQuotaItem[]>(() => {
    const activeHostId = activeHost?.id ?? activeSession?.hostId ?? null;
    const resident = resolveResidentQuotaEntries({
      quotaByNodeSource,
      activeHostId,
      hosts,
      sessions: effectiveSessions,
    });

    const combined: ResidentQuotaEntry[] = [...resident];
    if (
      activeSession &&
      activeSessionQuota &&
      shouldIncludeActiveSessionFallbackQuota(activeSessionQuota.snapshot)
    ) {
      const alreadyPresent = combined.some(
        (entry) =>
          entry.nodeId === activeSession.hostId &&
          entry.sourceKey === activeSessionQuota.sourceKey,
      );
      if (!alreadyPresent) {
        const sessionHost =
          hosts.find((h) => h.id === activeSession.hostId) ?? activeHost;
        const snap = activeSessionQuota.snapshot;
        combined.unshift({
          nodeId: activeSession.hostId,
          hostName: sessionHost?.name ?? activeSession.hostName ?? activeSession.hostId,
          isLocalHost: Boolean(sessionHost ? sessionHost.isLocal : !activeSession.isRemote),
          isActiveHost: activeSession.hostId === activeHostId,
          sourceKey: activeSessionQuota.sourceKey,
          displayName:
            snap.displayName?.trim() || snap.engineId || activeSessionQuota.sourceKey,
          snapshot: snap,
          isLow: false,
          isExhausted: snap.pools.some(
            (p) => !p.informational && p.state === "exhausted",
          ),
          isAuthRequired:
            snap.status === "auth_required" || snap.status === "ineligible",
        });
      }
    }

    return combined.map((entry) => {
      const host =
        hosts.find((h) => h.id === entry.nodeId) ??
        (activeHost && activeHost.id === entry.nodeId ? activeHost : null);
      const isRemoteHost = Boolean(host ? !host.isLocal : !entry.isLocalHost);
      const isHostOffline = Boolean(host && host.status !== "online");
      const isActiveSessionSource = Boolean(
        activeSession &&
          activeSession.hostId === entry.nodeId &&
          activeSessionQuota?.sourceKey === entry.sourceKey,
      );
      const presentation = resolveQuotaSlotPresentation(
        entry.snapshot,
        isActiveSessionSource ? activeSession?.model : undefined,
        { hostOffline: isHostOffline, nowMs: effectiveNowMs },
      );
      const canRefresh = Boolean(
        onRefreshQuota && !entry.snapshot.refreshing && !isHostOffline,
      );
      return {
        key: `${entry.nodeId}::${entry.sourceKey}`,
        entry,
        host,
        isRemoteHost,
        isHostOffline,
        isActiveSessionSource,
        providerId: isActiveSessionSource ? activeSession?.provider : undefined,
        presentation,
        canRefresh,
      };
    });
  }, [
    activeHost,
    activeSession,
    activeSessionQuota,
    effectiveNowMs,
    effectiveSessions,
    hosts,
    onRefreshQuota,
    quotaByNodeSource,
  ]);

  const hasQuotaEntries = resolvedQuotaItems.length > 0;
  const anyQuotaCountdown = resolvedQuotaItems.some((item) =>
    Boolean(item.presentation.countdown),
  );
  const canRefreshAnyQuota = resolvedQuotaItems.some((item) => item.canRefresh);

  const visibleHosts = hosts.filter((h) => h.lifecycle !== "hidden");
  const alertHosts = visibleHosts.filter((h) => h.lifecycle !== "discovered");
  const alertHost =
    alertHosts.find((h) => h.status === "offline") ??
    alertHosts.find((h) => h.status === "degraded") ??
    null;
  const connectingHost = !alertHost
    ? (alertHosts.find((h) => isHostConnecting(h.status)) ?? null)
    : null;
  const isInitialBootHost =
    !alertHost && !connectingHost && visibleHosts.length === 0;
  const hasHostEmergency = Boolean(
    alertHost || connectingHost || isInitialBootHost,
  );

  const hostClass = alertHost
    ? alertHost.status === "offline"
      ? "sb-host-offline"
      : "sb-host-degraded"
    : connectingHost || isInitialBootHost
      ? "sb-host-connecting"
      : "";
  const hostTooltip = alertHost
    ? `${alertHost.name} · ${formatHostStatusFull(alertHost.status)}（点击管理或重连）`
    : connectingHost
      ? `${connectingHost.name} · ${formatHostStatusFull(connectingHost.status)}`
      : "正在启动并连接节点…";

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
    if (openSlot === "quota" && !hasQuotaEntries) {
      setOpenSlot(null);
      previousFocusRef.current = null;
    }
  }, [hasQuotaEntries, openSlot]);

  useEffect(() => {
    if (openSlot === "host" && !hasHostEmergency) {
      setOpenSlot(null);
    }
  }, [hasHostEmergency, openSlot]);

  useEffect(() => {
    if (nowMsProp !== undefined) return;
    if (openSlot !== "quota" && !anyQuotaCountdown) {
      return;
    }
    setLiveNowMs(Date.now());
    const id = window.setInterval(() => setLiveNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, [anyQuotaCountdown, nowMsProp, openSlot]);

  useEffect(() => {
    const onToggleQuota = () => {
      if (!hasQuotaEntries) return;
      toggle("quota");
    };
    window.addEventListener("metis:quota-popover-toggle", onToggleQuota);
    return () =>
      window.removeEventListener("metis:quota-popover-toggle", onToggleQuota);
  }, [hasQuotaEntries, toggle]);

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
          canRefresh: canRefreshAnyQuota,
        });
        if (action === "close") {
          e.preventDefault();
          e.stopPropagation();
          closeQuotaPopover(true);
        } else if (action === "refresh") {
          e.preventDefault();
          e.stopPropagation();
          for (const item of resolvedQuotaItems) {
            if (item.canRefresh) {
              onRefreshQuota?.(item.entry.nodeId, item.entry.sourceKey, "manual");
            }
          }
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
    canRefreshAnyQuota,
    closeQuotaPopover,
    onRefreshQuota,
    openSlot,
    resolvedQuotaItems,
  ]);

  const branchName = activeSession?.branch?.trim() ?? "";
  const hasBranch = branchName.length > 0;

  const mcpCount = mcpServers
    ? mcpServers.length
    : (activeSession?.telemetry.mcpConnected ?? 0);
  const jobsCount = activeSession?.telemetry.backgroundJobs ?? 0;
  const zoomPct = Math.round(zoomFactor * 100);

  const renderQuotaSection = (item: ResolvedQuotaItem, isGrouped: boolean) => {
    const snap = item.entry.snapshot;
    const displayName = item.entry.displayName;
    const freshnessAge = formatFreshnessAge(
      snap.capturedAtMs ?? snap.fetchedAt,
      effectiveNowMs,
    );
    const footerText = item.isHostOffline
      ? `主机离线 · 更新于 ${freshnessAge} · 仅展示当前主机配额`
      : snap.status === "degraded"
        ? `刷新受限 · 更新于 ${freshnessAge} · 仅展示当前主机配额`
        : `更新于 ${freshnessAge} · 仅展示当前主机配额`;
    const showErrorOrEmptyNotice =
      item.presentation.orderedPools.length === 0 ||
      Boolean(snap.errorMessage) ||
      snap.status === "auth_required";
    const safeVerificationUrl = isSafeHttpsUrl(snap.verificationUrl)
      ? snap.verificationUrl!.trim()
      : null;
    const authEngineId =
      snap.engineId?.trim() ||
      (item.entry.sourceKey.startsWith("acp:")
        ? item.entry.sourceKey.slice("acp:".length).trim()
        : "");
    const showLoginAction =
      snap.status === "auth_required" && authEngineId.length > 0;

    return (
      <div
        key={item.key}
        className={isGrouped ? "sb-quota-group" : "sb-quota-single"}
        data-testid={isGrouped ? "sb-quota-group" : undefined}
        data-source-key={item.entry.sourceKey}
        data-node-id={item.entry.nodeId}
      >
        <div className="sb-quota-head">
          <div className="sb-quota-head-title">
            <ProviderGlyph
              engineId={snap.engineId}
              providerId={item.providerId}
              sourceKey={item.entry.sourceKey}
              size={12}
              className="sb-quota-head-glyph"
            />
            <span className="sb-quota-provider sb-truncate">
              {displayName}
            </span>
            {item.isRemoteHost && item.entry.hostName && (
              <span
                className="sb-quota-host sb-truncate"
                data-testid="sb-quota-remote-host"
              >
                · {item.entry.hostName}
              </span>
            )}
            {snap.tier?.name && (
              <span className="sb-quota-tier">({snap.tier.name})</span>
            )}
          </div>
          <button
            type="button"
            className="sb-quota-refresh-btn"
            aria-label="刷新配额 (r)"
            title="刷新配额 (r)"
            disabled={!item.canRefresh}
            data-testid="sb-quota-refresh-btn"
            onClick={() =>
              onRefreshQuota?.(item.entry.nodeId, item.entry.sourceKey, "manual")
            }
          >
            <RefreshCw
              size={12}
              className={snap.refreshing ? "sb-quota-spin" : undefined}
              aria-hidden="true"
            />
          </button>
        </div>

        {item.presentation.orderedPools.length > 0 && (
          <div className="sb-quota-pools">
            {item.presentation.orderedPools.map((pool) => {
              const isMatched =
                item.presentation.matched?.pool.poolId === pool.poolId;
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
                      <span className="sb-quota-current-pill">当前</span>
                    )}
                  </div>

                  {pool.informational ? (
                    <div className="sb-quota-info-body">
                      <p className="sb-quota-info-desc">
                        {pool.description || "当前计划不适用固定窗口配额。"}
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
                    <div className="sb-quota-empty-meter">配额不可用</div>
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
                          <div key={meter.meterId} className="sb-quota-meter">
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
          <div className="sb-quota-notice" data-testid="sb-quota-notice">
            <div className="sb-quota-notice-text">
              {snap.errorMessage || resolveQuotaFallbackNotice(snap)}
            </div>
            <div className="sb-quota-notice-actions">
              {showLoginAction && (
                <button
                  type="button"
                  className="sb-pop-action sb-pop-action-primary"
                  disabled={item.isHostOffline}
                  data-testid="sb-quota-login-btn"
                  title={
                    item.isHostOffline
                      ? "主机离线，重连后可前往登录"
                      : `前往 ${displayName} 登录`
                  }
                  onClick={() => {
                    closeQuotaPopover(false);
                    dispatchOpenEngineAuth(item.entry.nodeId, authEngineId);
                  }}
                >
                  <KeyRound size={10} aria-hidden="true" />
                  <span>立即登录</span>
                </button>
              )}
              <button
                type="button"
                className="sb-pop-action"
                disabled={!item.canRefresh}
                onClick={() =>
                  onRefreshQuota?.(
                    item.entry.nodeId,
                    item.entry.sourceKey,
                    "manual",
                  )
                }
              >
                <RefreshCw
                  size={10}
                  className={snap.refreshing ? "sb-quota-spin" : undefined}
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
          className={`sb-quota-footer ${item.isHostOffline || snap.status === "degraded" ? "sb-quota-footer-warn" : ""}`.trim()}
          data-testid="sb-quota-footer"
        >
          {footerText}
        </div>
      </div>
    );
  };

  return (
    <footer ref={barRef} className="global-statusbar" aria-label="全局状态栏">
      <div className="sb-left">
        {hasHostEmergency && (
          <div className="sb-anchor" data-testid="sb-host-alert-anchor">
            <button
              type="button"
              className={`sb-slot ${hostClass} ${openSlot === "host" ? "open" : ""}`.trim()}
              onClick={() => toggle("host")}
              aria-expanded={openSlot === "host"}
              aria-label="节点异常告警"
              title={hostTooltip}
              data-testid="sb-host-alert-slot"
            >
              {alertHost ? (
                <>
                  <AlertTriangle size={12} aria-hidden="true" />
                  <span className="sb-truncate">
                    {alertHost.name} · {formatHostStatusShort(alertHost.status)}
                  </span>
                </>
              ) : connectingHost ? (
                <>
                  <span className="sb-dot connecting" aria-hidden="true" />
                  <span className="sb-truncate">
                    {connectingHost.name} ·{" "}
                    {formatHostStatusShort(connectingHost.status)}
                  </span>
                </>
              ) : (
                <>
                  <span className="sb-dot connecting" aria-hidden="true" />
                  <span className="sb-truncate">正在连接…</span>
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
        )}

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
        {hasQuotaEntries &&
          (() => {
            const primary = resolvedQuotaItems[0]!;
            const isMulti = resolvedQuotaItems.length > 1;
            const overallMode = resolveHighestUrgencyQuotaMode(
              resolvedQuotaItems.map((item) => item.presentation.mode),
            );
            const overallToneClass =
              overallMode === "danger"
                ? "sb-quota-danger"
                : overallMode === "warning" ||
                    overallMode === "error" ||
                    overallMode === "auth_required"
                  ? "sb-quota-warning"
                  : "";
            const overallShedClass = resolvedQuotaItems.some((item) =>
              isQuotaModeUrgent(item.presentation.mode),
            )
              ? ""
              : "sb-shed-2";
            const overallStaleClass = resolvedQuotaItems.some(
              (item) =>
                item.presentation.stale &&
                (item.presentation.mode === "ready" ||
                  item.presentation.mode === "warning" ||
                  item.presentation.mode === "danger"),
            )
              ? "sb-quota-stale"
              : "";

            const inlineItems = resolvedQuotaItems.slice(
              0,
              MAX_INLINE_QUOTA_BADGES,
            );
            const overflowCount = Math.max(
              0,
              resolvedQuotaItems.length - inlineItems.length,
            );

            const titleSegments = resolvedQuotaItems.map((item) => {
              const parts = [
                `${item.entry.displayName}${!item.entry.isActiveHost ? `@${item.entry.hostName}` : ""} 配额`,
                item.presentation.matched?.pool.label,
                item.presentation.label,
                item.presentation.countdown
                  ? `${item.presentation.countdown} 后重置`
                  : null,
                item.isHostOffline
                  ? "主机离线 · 缓存"
                  : item.entry.snapshot.status === "degraded"
                    ? "刷新受限 · 缓存"
                    : null,
              ].filter(Boolean);
              return parts.join(" · ");
            });

            const ariaLabel = isMulti
              ? `订阅配额 ${resolvedQuotaItems.map((item) => `${item.entry.displayName} ${item.presentation.label}`).join("，")}`
              : `${primary.entry.displayName} 配额 ${primary.presentation.label}`;

            return (
              <>
                <div
                  className={`sb-anchor ${overallShedClass}`.trim()}
                  data-testid="sb-quota-anchor"
                >
                  <button
                    ref={quotaTriggerRef}
                    type="button"
                    className={`sb-slot sb-quota-slot mono ${isMulti ? "is-multi" : ""} ${overallToneClass} ${overallStaleClass} ${openSlot === "quota" ? "open" : ""}`.trim()}
                    onClick={() => toggle("quota")}
                    aria-expanded={openSlot === "quota"}
                    aria-label={ariaLabel}
                    title={`${titleSegments.join(" | ")} (g q)`}
                    data-testid="sb-quota-slot"
                    data-quota-mode={overallMode}
                    data-quota-count={String(resolvedQuotaItems.length)}
                  >
                    {isMulti ? (
                      <>
                        {inlineItems.map((item, idx) => {
                          const itemTone =
                            item.presentation.mode === "danger"
                              ? "is-danger"
                              : item.presentation.mode === "warning" ||
                                  item.presentation.mode === "auth_required" ||
                                  item.presentation.mode === "error"
                                ? "is-warning"
                                : "";
                          return (
                            <span
                              key={item.key}
                              className="sb-quota-inline-wrap"
                            >
                              {idx > 0 && (
                                <span
                                  className="sb-quota-inline-sep"
                                  aria-hidden="true"
                                >
                                  ·
                                </span>
                              )}
                              <span
                                className={`sb-quota-inline-item ${itemTone}`.trim()}
                                data-source-key={item.entry.sourceKey}
                                data-node-id={item.entry.nodeId}
                              >
                                <QuotaSlotIcon
                                  presentation={item.presentation}
                                  engineId={item.entry.snapshot.engineId}
                                  providerId={item.providerId}
                                  sourceKey={item.entry.sourceKey}
                                />
                                <span className="sb-quota-value">
                                  {item.presentation.label}
                                </span>
                                {!item.entry.isActiveHost && (
                                  <span className="sb-quota-host-tag">
                                    @{item.entry.hostName}
                                  </span>
                                )}
                              </span>
                            </span>
                          );
                        })}
                        {overflowCount > 0 && (
                          <span className="sb-quota-overflow tnum">
                            +{overflowCount}
                          </span>
                        )}
                      </>
                    ) : (
                      <>
                        <QuotaSlotIcon
                          presentation={primary.presentation}
                          engineId={primary.entry.snapshot.engineId}
                          providerId={primary.providerId}
                          sourceKey={primary.entry.sourceKey}
                        />
                        <span className="sb-quota-value">
                          {primary.presentation.label}
                        </span>
                        {primary.presentation.countdown && (
                          <span className="sb-quota-countdown">
                            {" "}
                            · {primary.presentation.countdown}
                          </span>
                        )}
                      </>
                    )}
                  </button>
                  {openSlot === "quota" && (
                    <div
                      className={`sb-popover align-right sb-quota-popover${isMulti ? " is-multi" : ""}`}
                      role="dialog"
                      aria-label="引擎配额详情"
                      data-testid="sb-quota-popover"
                    >
                      {resolvedQuotaItems.map((item, idx) => (
                        <div key={item.key} className="sb-quota-group-wrap">
                          {idx > 0 && <div className="sb-pop-sep" />}
                          {renderQuotaSection(item, isMulti)}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <span
                  className={`sb-divider ${overallShedClass}`.trim()}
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
