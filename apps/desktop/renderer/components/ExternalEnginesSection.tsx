import { useCallback, useEffect, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import {
  convertExternalEngineToProviderQuota,
  quotaNodeSourceKey,
} from "../bridge/quota-store";
import { writeClipboardText } from "../bridge/snapshot-utils";
import type {
  ExternalEngineInfo,
  ProviderQuotaSnapshot,
} from "../bridge/types";
import {
  formatFreshnessAge,
  formatMeterRemainingForPopover,
  formatQuotaWindowLabel,
  isSafeHttpsUrl,
} from "./quota-display-utils";

export interface ExternalEnginesSectionProps {
  nodeId: string;
  onOpenGoogleApiKey?: () => void;
}

function statusMeta(status: ExternalEngineInfo["status"]): {
  dot: string;
  label: string;
} {
  switch (status) {
    case "ready":
      return { dot: "dot-online", label: "已就绪" };
    case "installed":
      return { dot: "dot-degraded", label: "已安装 · 未连接" };
    case "auth_required":
      return { dot: "dot-degraded", label: "待登录" };
    case "ineligible":
      return { dot: "dot-degraded", label: "当前账号无使用资格" };
    case "connecting":
      return { dot: "dot-working", label: "连接中…" };
    case "error":
      return { dot: "dot-offline", label: "连接异常" };
    default:
      return { dot: "dot-offline", label: "未安装" };
  }
}

function formatResetTime(raw?: string): { short: string; full: string } | null {
  if (!raw?.trim()) return null;
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return { short: raw.trim(), full: raw.trim() };
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const sameYear = d.getFullYear() === now.getFullYear();
  const short = `${sameYear ? "" : `${d.getFullYear()}-`}${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const full = new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    timeZoneName: "short",
    hour12: false,
  }).format(d);
  return { short, full };
}

function QuotaReadout({ quota }: { quota: ProviderQuotaSnapshot }) {
  if (quota.pools.length === 0) return null;
  const capturedAtMs = quota.capturedAtMs ?? quota.fetchedAt;
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "6px",
        marginTop: "4px",
      }}
    >
      {quota.pools.map((pool) => (
        <div
          key={pool.poolId}
          style={{
            padding: "8px 10px",
            borderRadius: "8px",
            background: "var(--metis-bg-canvas)",
            border: "1px solid var(--metis-border-subtle)",
            fontSize: "12px",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: "8px",
            }}
          >
            <div
              style={{ display: "flex", flexDirection: "column", gap: "2px" }}
            >
              <span className="st-row-label">{pool.label ?? pool.poolId}</span>
              {pool.description && (
                <span className="st-muted" style={{ fontSize: "11px" }}>
                  {pool.description}
                </span>
              )}
            </div>
            {!pool.informational && pool.state && (
              <span
                className={`st-pill ${pool.state === "available" ? "online" : ""}`}
              >
                {pool.state === "available"
                  ? "可用"
                  : pool.state === "exhausted"
                    ? "已耗尽"
                    : "不可用"}
              </span>
            )}
          </div>
          {!pool.informational &&
            pool.meters.map((m) => {
              const meterView = formatMeterRemainingForPopover(m);
              const resetLabel = formatResetTime(m.resetsAt);
              const windowLabel =
                formatQuotaWindowLabel(m.window) || m.label || m.meterId;
              return (
                <div
                  key={m.meterId}
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "4px",
                    marginTop: "6px",
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: "8px",
                    }}
                  >
                    <span className="st-muted">{windowLabel}</span>
                    <span
                      className="mono"
                      style={{ color: "var(--metis-text-secondary)" }}
                      title={
                        resetLabel
                          ? `本地重置时间：${resetLabel.full}`
                          : undefined
                      }
                    >
                      {meterView.unavailable
                        ? "不可用"
                        : meterView.pct !== undefined
                          ? `剩余 ${meterView.text}`
                          : meterView.text}
                      {resetLabel ? ` · 重置 ${resetLabel.short}` : ""}
                    </span>
                  </div>
                  {!meterView.unavailable &&
                    meterView.pct !== undefined &&
                    meterView.barTone !== null && (
                      <div
                        style={{
                          height: "4px",
                          borderRadius: "999px",
                          background: "var(--metis-border-subtle)",
                          overflow: "hidden",
                        }}
                      >
                        <div
                          style={{
                            width: `${Math.max(0, Math.min(100, meterView.pct))}%`,
                            height: "100%",
                            background:
                              meterView.barTone === "danger"
                                ? "var(--metis-status-danger)"
                                : meterView.barTone === "warning"
                                  ? "var(--metis-status-degraded)"
                                  : "var(--metis-text-secondary)",
                          }}
                        />
                      </div>
                    )}
                </div>
              );
            })}
        </div>
      ))}
      <div className="st-muted" style={{ fontSize: "11px" }}>
        更新于 {formatFreshnessAge(capturedAtMs)} · 对话结束后自动低频同步（空闲不轮询）
      </div>
    </div>
  );
}

export function ExternalEnginesSection({
  nodeId,
  onOpenGoogleApiKey,
}: ExternalEnginesSectionProps) {
  const { bridge, snapshot } = useMetisBridge();
  const [sectionOpen, setSectionOpen] = useState(false);
  const [fallbackEngines, setFallbackEngines] = useState<
    readonly ExternalEngineInfo[]
  >([]);
  const [loading, setLoading] = useState(false);
  const [probing, setProbing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [advPathOpen, setAdvPathOpen] = useState<Record<string, boolean>>({});
  const [pathDrafts, setPathDrafts] = useState<Record<string, string>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<{
    engineId: string;
    action: "disconnect" | "delete";
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [customOpen, setCustomOpen] = useState(false);
  const [customId, setCustomId] = useState("");
  const [customName, setCustomName] = useState("");
  const [customCmd, setCustomCmd] = useState("");
  const [customArgs, setCustomArgs] = useState("acp");

  const supported = Boolean(bridge.listExternalEngines);
  const snapshotEngines = snapshot?.externalEnginesByNode?.[nodeId];
  const engines = snapshotEngines ?? fallbackEngines;
  const quotaByNodeSource = snapshot?.quotaByNodeSource ?? {};

  const loadEngines = useCallback(
    async (probe: boolean) => {
      if (!bridge.listExternalEngines) return;
      if (probe) setProbing(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await bridge.listExternalEngines(nodeId, { probe });
        if (!res.ok) {
          setError(res.error ?? "读取外部引擎状态失败");
          return;
        }
        setFallbackEngines(res.engines);
      } finally {
        setLoading(false);
        setProbing(false);
      }
    },
    [bridge, nodeId],
  );

  useEffect(() => {
    setPendingConfirm(null);
    setExpandedId(null);
    setCustomOpen(false);
    setFallbackEngines([]);
  }, [nodeId]);

  useEffect(() => {
    if (!sectionOpen) setPendingConfirm(null);
  }, [sectionOpen]);

  useEffect(() => {
    setPendingConfirm((cur) =>
      cur && cur.engineId !== expandedId ? null : cur,
    );
  }, [expandedId]);

  useEffect(() => {
    if (sectionOpen && supported) {
      void loadEngines(false);
    }
  }, [sectionOpen, supported, loadEngines]);

  const copyCommand = async (key: string, text: string) => {
    await writeClipboardText(text);
    setCopiedKey(key);
    window.setTimeout(
      () => setCopiedKey((cur) => (cur === key ? null : cur)),
      1600,
    );
  };

  const handleConnect = async (engine: ExternalEngineInfo) => {
    if (!bridge.connectExternalEngine || busyId) return;
    setBusyId(engine.id);
    setError(null);
    try {
      const override = pathDrafts[engine.id] ?? engine.commandOverride;
      const res = await bridge.connectExternalEngine(
        nodeId,
        engine.id,
        override,
      );
      if (!res.ok) {
        setError(res.error ?? "连接引擎失败");
        return;
      }
      if (res.engine) {
        setFallbackEngines((prev) =>
          prev.map((item) => (item.id === res.engine!.id ? res.engine! : item)),
        );
        setExpandedId(res.engine.id);
      } else {
        await loadEngines(false);
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleDisconnect = async (driverId: string) => {
    if (!bridge.disconnectExternalEngine || busyId) return;
    setBusyId(driverId);
    setError(null);
    try {
      const res = await bridge.disconnectExternalEngine(nodeId, driverId);
      if (!res.ok) {
        setError(res.error ?? "断开引擎失败");
        return;
      }
      if (snapshotEngines === undefined) {
        await loadEngines(false);
      }
    } finally {
      setPendingConfirm((cur) => (cur?.engineId === driverId ? null : cur));
      setBusyId(null);
    }
  };

  const handleRefreshQuota = async (driverId: string) => {
    if ((!bridge.refreshQuota && !bridge.refreshExternalQuota) || busyId) return;
    setBusyId(`quota:${driverId}`);
    setError(null);
    try {
      if (bridge.refreshQuota) {
        await bridge.refreshQuota(nodeId, `acp:${driverId}`, "manual");
        return;
      }
      if (bridge.refreshExternalQuota) {
        const res = await bridge.refreshExternalQuota(nodeId, driverId);
        if (!res.ok) {
          setError(res.error ?? "刷新额度失败");
          return;
        }
        const nextQuota = res.quotas[driverId];
        if (nextQuota) {
          setFallbackEngines((prev) =>
            prev.map((e) => (e.id === driverId ? { ...e, quota: nextQuota } : e)),
          );
        }
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleSaveCustom = async () => {
    if (!bridge.saveCustomExternalEngine || busyId) return;
    const id = customId.trim();
    const command = customCmd.trim();
    if (!id || !command) {
      setError("请填写自定义引擎 ID 与启动命令。");
      return;
    }
    setBusyId("custom:save");
    setError(null);
    try {
      const args = customArgs.trim() ? customArgs.trim().split(/\s+/) : [];
      const res = await bridge.saveCustomExternalEngine(nodeId, {
        id,
        displayName: customName.trim() || id,
        command,
        args,
      });
      if (!res.ok) {
        setError(res.error ?? "保存自定义引擎失败");
        return;
      }
      setCustomId("");
      setCustomName("");
      setCustomCmd("");
      setCustomArgs("acp");
      setCustomOpen(false);
      await loadEngines(true);
    } finally {
      setBusyId(null);
    }
  };

  const handleDeleteCustom = async (driverId: string) => {
    if (!bridge.deleteCustomExternalEngine || busyId) return;
    setBusyId(driverId);
    setError(null);
    try {
      const res = await bridge.deleteCustomExternalEngine(nodeId, driverId);
      if (!res.ok) {
        setError(res.error ?? "删除自定义引擎失败");
        return;
      }
      await loadEngines(false);
    } finally {
      setPendingConfirm((cur) => (cur?.engineId === driverId ? null : cur));
      setBusyId(null);
    }
  };

  if (!supported) return null;

  const enabledCount = engines.filter(
    (e) => e.enabled && e.status === "ready",
  ).length;

  return (
    <section className="st-section">
      <div className="st-hidden-block">
        <button
          type="button"
          className="st-hidden-toggle"
          aria-expanded={sectionOpen}
          onClick={() => setSectionOpen((v) => !v)}
        >
          {sectionOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <span>
            外部智能体引擎（订阅直连 / ACP）
            {enabledCount > 0 ? ` · ${enabledCount} 已连接` : ""}
          </span>
        </button>

        {sectionOpen && (
          <div className="st-provider-list" style={{ marginTop: "8px" }}>
            <div
              className="st-hint-banner"
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "8px",
                flexWrap: "wrap",
              }}
            >
              <span>
                按需复用目标节点上已安装的官方 CLI
                与订阅额度；未启用时零后台进程。
              </span>
              <div className="st-row-ctrl">
                <button
                  type="button"
                  className="st-ghost-btn"
                  disabled={probing || loading}
                  onClick={() => void loadEngines(true)}
                >
                  <RefreshCw size={12} />
                  <span>{probing ? "检测中…" : "检测节点已安装引擎"}</span>
                </button>
                <button
                  type="button"
                  className="st-ghost-btn"
                  onClick={() => setCustomOpen((v) => !v)}
                >
                  <Plus size={12} />
                  <span>自定义 ACP 命令</span>
                </button>
              </div>
            </div>

            {error && <div className="st-error">{error}</div>}

            {customOpen && (
              <div className="st-provider-card expanded">
                <div
                  className="st-provider-body"
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "8px",
                  }}
                >
                  <div className="st-row-label">添加自定义 ACP 引擎</div>
                  <div className="st-inline-form">
                    <input
                      type="text"
                      className="st-input mono"
                      value={customId}
                      onChange={(e) => setCustomId(e.target.value)}
                      placeholder="引擎 ID（如 my-acp）"
                    />
                    <input
                      type="text"
                      className="st-input"
                      value={customName}
                      onChange={(e) => setCustomName(e.target.value)}
                      placeholder="显示名称"
                    />
                  </div>
                  <div className="st-inline-form">
                    <input
                      type="text"
                      className="st-input mono st-input-grow"
                      value={customCmd}
                      onChange={(e) => setCustomCmd(e.target.value)}
                      placeholder="命令或绝对路径（如 /usr/local/bin/my-agent）"
                    />
                    <input
                      type="text"
                      className="st-input mono"
                      value={customArgs}
                      onChange={(e) => setCustomArgs(e.target.value)}
                      placeholder="参数（如 acp）"
                    />
                  </div>
                  <div className="st-provider-actions">
                    <div />
                    <div className="st-row-ctrl">
                      <button
                        type="button"
                        className="st-ghost-btn"
                        onClick={() => setCustomOpen(false)}
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        className="btn-primary st-btn-sm"
                        disabled={busyId === "custom:save"}
                        onClick={() => void handleSaveCustom()}
                      >
                        <span>
                          {busyId === "custom:save" ? "保存中…" : "保存"}
                        </span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            )}

            {loading && engines.length === 0 ? (
              <div className="st-muted">正在读取节点外部引擎目录…</div>
            ) : (
              engines.map((engine) => {
                const expanded = expandedId === engine.id;
                const meta = statusMeta(engine.status);
                const isAdvOpen = Boolean(advPathOpen[engine.id]);
                const pathDraft =
                  pathDrafts[engine.id] ?? engine.commandOverride ?? "";
                const loginCmd =
                  engine.id === "agy"
                    ? "agy acp --login"
                    : `${engine.command} ${engine.args.join(" ")}`.trim();
                const liveQuota =
                  quotaByNodeSource[
                    quotaNodeSourceKey(nodeId, `acp:${engine.id}`)
                  ] ?? convertExternalEngineToProviderQuota(engine);
                const quotaBusy =
                  busyId === `quota:${engine.id}` ||
                  Boolean(liveQuota?.refreshing);

                return (
                  <div
                    key={`${nodeId}:${engine.id}`}
                    className={`st-provider-card ${expanded ? "expanded" : ""}`}
                  >
                    <button
                      type="button"
                      className="st-provider-head"
                      aria-expanded={expanded}
                      onClick={() =>
                        setExpandedId((cur) =>
                          cur === engine.id ? null : engine.id,
                        )
                      }
                    >
                      <span className="st-row-ctrl">
                        {expanded ? (
                          <ChevronDown size={13} />
                        ) : (
                          <ChevronRight size={13} />
                        )}
                        <span className="st-row-label">
                          {engine.displayName}
                        </span>
                        {!engine.builtin && (
                          <span className="st-pill">自定义</span>
                        )}
                        {engine.version && (
                          <span className="st-muted mono">
                            v{engine.version}
                          </span>
                        )}
                        {engine.tier?.name && (
                          <span className="st-pill online">
                            {engine.tier.name}
                          </span>
                        )}
                      </span>
                      <span className="st-row-ctrl">
                        <span className={`status-dot ${meta.dot}`} />
                        <span className="st-muted">{meta.label}</span>
                      </span>
                    </button>

                    {expanded && (
                      <div className="st-provider-body">
                        {engine.versionWarning && (
                          <div className="st-hint-banner">
                            {engine.versionWarning}
                          </div>
                        )}

                        {engine.status === "ineligible" && (
                          <div
                            className="st-hint-banner"
                            style={{
                              display: "flex",
                              flexDirection: "column",
                              gap: "6px",
                            }}
                          >
                            <div>
                              当前登录账号暂无该引擎使用资格（可能尚未订阅对应计划、地区受限或需完成官方校验）。
                            </div>
                            {engine.reason && (
                              <div className="st-muted mono">
                                {engine.reason}
                              </div>
                            )}
                            <div
                              className="st-row-ctrl"
                              style={{ flexWrap: "wrap" }}
                            >
                              <button
                                type="button"
                                className="st-ghost-btn"
                                onClick={() =>
                                  void copyCommand(
                                    `relogin:${engine.id}`,
                                    loginCmd,
                                  )
                                }
                              >
                                {copiedKey === `relogin:${engine.id}` ? (
                                  <Check size={12} />
                                ) : (
                                  <Copy size={12} />
                                )}
                                <span>复制重登命令（切换账号）</span>
                              </button>
                              {isSafeHttpsUrl(engine.verificationUrl) && (
                                <a
                                  className="st-ghost-btn"
                                  href={engine.verificationUrl}
                                  target="_blank"
                                  rel="noreferrer noopener"
                                >
                                  <ExternalLink size={12} />
                                  <span>打开官方说明</span>
                                </a>
                              )}
                              {engine.id === "agy" && onOpenGoogleApiKey && (
                                <button
                                  type="button"
                                  className="st-ghost-btn"
                                  onClick={onOpenGoogleApiKey}
                                >
                                  <span>改用 Google API Key</span>
                                </button>
                              )}
                            </div>
                          </div>
                        )}

                        {engine.status === "auth_required" && (
                          <div
                            className="st-hint-banner"
                            style={{
                              display: "flex",
                              flexDirection: "column",
                              gap: "6px",
                            }}
                          >
                            <div>
                              节点上尚未完成官方 CLI
                              登录。请在对应节点终端执行官方登录命令后再点击「连接」：
                            </div>
                            <div className="st-row-ctrl">
                              <code className="mono">{loginCmd}</code>
                              <button
                                type="button"
                                className="st-ghost-btn"
                                onClick={() =>
                                  void copyCommand(
                                    `login:${engine.id}`,
                                    loginCmd,
                                  )
                                }
                              >
                                {copiedKey === `login:${engine.id}` ? (
                                  <Check size={12} />
                                ) : (
                                  <Copy size={12} />
                                )}
                                <span>复制命令</span>
                              </button>
                            </div>
                          </div>
                        )}

                        {engine.status === "not_installed" && (
                          <div
                            className="st-hint-banner"
                            style={{
                              display: "flex",
                              flexDirection: "column",
                              gap: "6px",
                            }}
                          >
                            <div>
                              尚未在目标节点检测到{" "}
                              <code className="mono">{engine.command}</code>
                              。请先按官方文档安装后重新检测，或在下方「高级」中指定二进制路径。
                            </div>
                            <div
                              className="st-row-ctrl"
                              style={{ flexWrap: "wrap" }}
                            >
                              {isSafeHttpsUrl(engine.installDocsUrl) && (
                                <a
                                  className="st-ghost-btn"
                                  href={engine.installDocsUrl}
                                  target="_blank"
                                  rel="noreferrer noopener"
                                >
                                  <ExternalLink size={12} />
                                  <span>官方安装文档</span>
                                </a>
                              )}
                              {engine.installCommandHint && (
                                <button
                                  type="button"
                                  className="st-ghost-btn"
                                  onClick={() =>
                                    void copyCommand(
                                      `hint:${engine.id}`,
                                      engine.installCommandHint!,
                                    )
                                  }
                                >
                                  {copiedKey === `hint:${engine.id}` ? (
                                    <Check size={12} />
                                  ) : (
                                    <Copy size={12} />
                                  )}
                                  <span>复制校验命令</span>
                                </button>
                              )}
                            </div>
                          </div>
                        )}

                        {engine.status === "error" && engine.reason && (
                          <div className="st-error">{engine.reason}</div>
                        )}

                        {liveQuota && <QuotaReadout quota={liveQuota} />}

                        <button
                          type="button"
                          className="st-hidden-toggle"
                          aria-expanded={isAdvOpen}
                          onClick={() =>
                            setAdvPathOpen((prev) => ({
                              ...prev,
                              [engine.id]: !prev[engine.id],
                            }))
                          }
                        >
                          {isAdvOpen ? (
                            <ChevronDown size={12} />
                          ) : (
                            <ChevronRight size={12} />
                          )}
                          <span>
                            高级：自定义可执行文件路径
                            {engine.commandOverride ? `（已覆盖）` : ""}
                          </span>
                        </button>
                        {isAdvOpen && (
                          <input
                            type="text"
                            className="st-input st-field-grow mono"
                            value={pathDraft}
                            onChange={(e) =>
                              setPathDrafts((prev) => ({
                                ...prev,
                                [engine.id]: e.target.value,
                              }))
                            }
                            placeholder={
                              engine.commandPath ||
                              `/usr/local/bin/${engine.command}（留空自动查找 PATH）`
                            }
                          />
                        )}

                        <div className="st-provider-actions">
                          <div className="st-muted mono">
                            {engine.commandPath ?? ""}
                          </div>
                          <div className="st-row-ctrl">
                            {pendingConfirm?.engineId === engine.id ? (
                              <>
                                <button
                                  type="button"
                                  className="btn-danger st-btn-sm"
                                  disabled={busyId === engine.id}
                                  aria-label={
                                    pendingConfirm.action === "disconnect"
                                      ? `确认断开外部引擎 ${engine.displayName}`
                                      : `确认删除自定义引擎 ${engine.displayName}`
                                  }
                                  onClick={() => {
                                    if (pendingConfirm.action === "disconnect")
                                      void handleDisconnect(engine.id);
                                    else void handleDeleteCustom(engine.id);
                                  }}
                                >
                                  <span>
                                    {busyId === engine.id
                                      ? pendingConfirm.action === "disconnect"
                                        ? "断开中…"
                                        : "删除中…"
                                      : pendingConfirm.action === "disconnect"
                                        ? "确认断开"
                                        : "确认删除"}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  className="st-ghost-btn"
                                  disabled={busyId === engine.id}
                                  aria-label={
                                    pendingConfirm.action === "disconnect"
                                      ? `取消断开外部引擎 ${engine.displayName}`
                                      : `取消删除自定义引擎 ${engine.displayName}`
                                  }
                                  onClick={() => setPendingConfirm(null)}
                                >
                                  取消
                                </button>
                              </>
                            ) : (
                              <>
                                {engine.status === "ready" ? (
                                  <>
                                    <button
                                      type="button"
                                      className="st-ghost-btn"
                                      disabled={quotaBusy}
                                      onClick={() =>
                                        void handleRefreshQuota(engine.id)
                                      }
                                    >
                                      <RefreshCw size={12} />
                                      <span>
                                        {quotaBusy ? "刷新中…" : "刷新额度"}
                                      </span>
                                    </button>
                                    <button
                                      type="button"
                                      className="st-ghost-btn"
                                      disabled={busyId === engine.id}
                                      onClick={() => void handleConnect(engine)}
                                    >
                                      <span>
                                        {busyId === engine.id
                                          ? "验证中…"
                                          : "重新验证"}
                                      </span>
                                    </button>
                                    <button
                                      type="button"
                                      className="st-ghost-btn danger"
                                      disabled={busyId === engine.id}
                                      aria-label={`断开外部引擎 ${engine.displayName}`}
                                      onClick={() =>
                                        setPendingConfirm({
                                          engineId: engine.id,
                                          action: "disconnect",
                                        })
                                      }
                                    >
                                      <span>断开</span>
                                    </button>
                                  </>
                                ) : (
                                  <button
                                    type="button"
                                    className="btn-primary st-btn-sm"
                                    disabled={busyId === engine.id}
                                    onClick={() => void handleConnect(engine)}
                                  >
                                    <span>
                                      {busyId === engine.id
                                        ? "连接中…"
                                        : "连接"}
                                    </span>
                                  </button>
                                )}
                                {!engine.builtin && (
                                  <button
                                    type="button"
                                    className="st-ghost-btn danger"
                                    disabled={busyId === engine.id}
                                    aria-label={`删除自定义引擎 ${engine.displayName}`}
                                    onClick={() =>
                                      setPendingConfirm({
                                        engineId: engine.id,
                                        action: "delete",
                                      })
                                    }
                                  >
                                    <Trash2 size={12} />
                                    <span>删除</span>
                                  </button>
                                )}
                              </>
                            )}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })
            )}
          </div>
        )}
      </div>
    </section>
  );
}
