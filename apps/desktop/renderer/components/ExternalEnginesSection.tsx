import { useCallback, useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  KeyRound,
  LogOut,
  Plus,
  RefreshCw,
  Send,
  Square,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import {
  evaluateMcpBudget,
  formatBytesKb,
  isMcpTransportSupportedByEngine,
  wouldExceedMcpBudget,
} from "@metis/client-core/mcp-budget";
import { sanitizeExternalElicitationUrl } from "@metis/protocol/runtime";
import { useMetisBridge } from "../bridge/context";
import { MetisCheckbox } from "./primitives/index";
import {
  convertExternalEngineToProviderQuota,
  quotaNodeSourceKey,
} from "../bridge/quota-store";
import { writeClipboardText } from "../bridge/snapshot-utils";
import type {
  ExternalEngineInfo,
  HostAuthTerminalState,
  HostEngineAuthMethod,
  HostMcpCatalogResponse,
  ProviderQuotaSnapshot,
} from "../bridge/types";
import {
  buildDynamicLoginCommand,
  extractSafeAuthUrls,
  formatAuthAccountBadge,
  formatAuthAccountTooltip,
  mergeAuthTerminalOutput,
} from "./auth-display-utils";
import {
  resolveEngineMcpState,
  shouldShowEngineMcpSection,
} from "./mcp-dirs-utils";
import {
  formatFreshnessAge,
  formatMeterRemainingForPopover,
  formatQuotaWindowLabel,
  isSafeHttpsUrl,
} from "./quota-display-utils";

export interface ExternalEnginesSectionProps {
  nodeId: string;
  onOpenGoogleApiKey?: () => void;
  focusEngineId?: string | null;
  onFocusEngineHandled?: () => void;
}

interface ActiveAuthTerminalState {
  readonly engineId: string;
  readonly loginSessionId: string;
  readonly methodId: string;
  readonly state: HostAuthTerminalState;
  readonly output: string;
  readonly outputSeq: number;
  readonly exitCode?: number | null;
  readonly errorMessage?: string;
}

interface PendingAgentAuthState {
  readonly verificationUrl?: string;
  readonly message?: string;
}

const AUTH_TERMINAL_POLL_INTERVAL_MS = 400;

function statusMeta(engine: ExternalEngineInfo): {
  dot: string;
  label: string;
} {
  if (
    engine.status === "auth_required" ||
    engine.authStatus?.state === "unauthenticated"
  ) {
    return { dot: "dot-degraded", label: "待登录" };
  }
  switch (engine.status) {
    case "ready":
      return { dot: "dot-online", label: "已就绪" };
    case "installed":
      return { dot: "dot-degraded", label: "已安装 · 未连接" };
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
  focusEngineId,
  onFocusEngineHandled,
}: ExternalEnginesSectionProps) {
  const { bridge, snapshot } = useMetisBridge();
  const [sectionOpen, setSectionOpen] = useState(Boolean(focusEngineId));
  const [fallbackEngines, setFallbackEngines] = useState<
    readonly ExternalEngineInfo[]
  >([]);
  const [loading, setLoading] = useState(false);
  const [probing, setProbing] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(() =>
    focusEngineId ? focusEngineId.replace(/^acp:/u, "").trim() || null : null,
  );
  const [advPathOpen, setAdvPathOpen] = useState<Record<string, boolean>>({});
  const [cmdFallbackOpen, setCmdFallbackOpen] = useState<
    Record<string, boolean>
  >({});
  const [pathDrafts, setPathDrafts] = useState<Record<string, string>>({});
  const [selectedMethodByEngine, setSelectedMethodByEngine] = useState<
    Record<string, string>
  >({});
  const [pendingAgentAuthByEngine, setPendingAgentAuthByEngine] = useState<
    Record<string, PendingAgentAuthState>
  >({});
  const [authNoticeByEngine, setAuthNoticeByEngine] = useState<
    Record<string, { tone: "ok" | "error" | "info"; text: string }>
  >({});
  const [authTerminal, setAuthTerminal] =
    useState<ActiveAuthTerminalState | null>(null);
  const [terminalInput, setTerminalInput] = useState("");
  const [terminalSending, setTerminalSending] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [pendingConfirm, setPendingConfirm] = useState<{
    engineId: string;
    action: "disconnect" | "delete" | "logout";
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [fallbackMcpCatalog, setFallbackMcpCatalog] =
    useState<HostMcpCatalogResponse | null>(null);
  const [mcpSectionOpen, setMcpSectionOpen] = useState<Record<string, boolean>>(
    {},
  );
  const [mcpDraftByEngine, setMcpDraftByEngine] = useState<
    Record<string, readonly string[]>
  >({});
  const [mcpSavingByEngine, setMcpSavingByEngine] = useState<
    Record<string, boolean>
  >({});
  const [mcpErrorByEngine, setMcpErrorByEngine] = useState<
    Record<string, string>
  >({});

  const [customOpen, setCustomOpen] = useState(false);
  const [customId, setCustomId] = useState("");
  const [customName, setCustomName] = useState("");
  const [customCmd, setCustomCmd] = useState("");
  const [customArgs, setCustomArgs] = useState("acp");

  const cardRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const terminalOutputRef = useRef<HTMLPreElement | null>(null);
  const authTerminalRef = useRef<ActiveAuthTerminalState | null>(null);
  authTerminalRef.current = authTerminal;
  const nodeIdRef = useRef(nodeId);
  nodeIdRef.current = nodeId;

  const supported = Boolean(bridge.listExternalEngines);
  const snapshotEngines = snapshot?.externalEnginesByNode?.[nodeId];
  const engines = snapshotEngines ?? fallbackEngines;
  const mcpCatalog =
    snapshot?.mcpCatalogByNode?.[nodeId] ?? fallbackMcpCatalog ?? undefined;
  const mcpServers = mcpCatalog?.servers ?? [];
  const quotaByNodeSource = snapshot?.quotaByNodeSource ?? {};
  const selectedHost = snapshot?.hosts.find((h) => h.id === nodeId);
  const hostOffline = Boolean(selectedHost && selectedHost.status !== "online");

  const loadMcpCatalog = useCallback(async () => {
    if (!bridge.getMcpCatalog) return;
    const reqNodeId = nodeId;
    try {
      const res = await bridge.getMcpCatalog(reqNodeId);
      if (nodeIdRef.current !== reqNodeId) return;
      if (res.ok && res.catalog) {
        setFallbackMcpCatalog(res.catalog);
      }
    } catch {
      // Non-blocking: MCP section simply stays hidden when catalog is unavailable.
    }
  }, [bridge, nodeId]);

  const loadEngines = useCallback(
    async (probe: boolean) => {
      if (!bridge.listExternalEngines) return;
      const reqNodeId = nodeId;
      if (probe) setProbing(true);
      else setLoading(true);
      setError(null);
      try {
        const res = await bridge.listExternalEngines(reqNodeId, { probe });
        if (nodeIdRef.current !== reqNodeId) return;
        if (!res.ok) {
          setError(res.error ?? "读取外部引擎状态失败");
          return;
        }
        setFallbackEngines(res.engines);
      } finally {
        if (nodeIdRef.current === reqNodeId) {
          setLoading(false);
          setProbing(false);
        }
      }
    },
    [bridge, nodeId],
  );

  useEffect(() => {
    setPendingConfirm(null);
    setExpandedId(null);
    setCustomOpen(false);
    setFallbackEngines([]);
    setFallbackMcpCatalog(null);
    setMcpDraftByEngine({});
    setMcpSavingByEngine({});
    setMcpErrorByEngine({});
    setAuthTerminal(null);
    setTerminalInput("");
    setPendingAgentAuthByEngine({});
    setAuthNoticeByEngine({});
  }, [nodeId]);

  useEffect(() => {
    if (!focusEngineId) return;
    const normalized = focusEngineId.replace(/^acp:/u, "").trim();
    if (!normalized) return;
    setSectionOpen(true);
    setExpandedId(normalized);
  }, [focusEngineId, nodeId]);

  useEffect(() => {
    if (!focusEngineId || !sectionOpen) return;
    const normalized = focusEngineId.replace(/^acp:/u, "").trim();
    if (!normalized) return;
    const cardEl = cardRefs.current[normalized];
    if (!cardEl) return;
    const prefersReduced =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (typeof cardEl.scrollIntoView === "function") {
      cardEl.scrollIntoView({
        behavior: prefersReduced ? "auto" : "smooth",
        block: "nearest",
      });
    }
    onFocusEngineHandled?.();
  }, [focusEngineId, sectionOpen, engines.length, onFocusEngineHandled]);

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
      void loadMcpCatalog();
    }
  }, [sectionOpen, supported, loadEngines, loadMcpCatalog]);

  // Poll host-controlled login terminal while running, with cleanup on unmount / close / node change.
  const activeLoginSessionId = authTerminal?.loginSessionId ?? null;
  const activeLoginState = authTerminal?.state ?? null;
  useEffect(() => {
    if (
      !activeLoginSessionId ||
      activeLoginState !== "running" ||
      !bridge.pollAuthTerminal ||
      hostOffline
    ) {
      return;
    }
    let cancelled = false;
    let timerId: number | undefined;

    const schedule = () => {
      if (cancelled) return;
      timerId = window.setTimeout(() => {
        void pollOnce();
      }, AUTH_TERMINAL_POLL_INTERVAL_MS);
    };

    const pollOnce = async () => {
      const current = authTerminalRef.current;
      if (
        cancelled ||
        !current ||
        current.loginSessionId !== activeLoginSessionId ||
        current.state !== "running"
      ) {
        return;
      }
      const res = await bridge.pollAuthTerminal!(
        nodeId,
        activeLoginSessionId,
        current.outputSeq,
      );
      if (cancelled) return;
      if (!res.ok || !res.response) {
        setAuthTerminal((prev) =>
          prev && prev.loginSessionId === activeLoginSessionId
            ? {
                ...prev,
                state: "failed",
                errorMessage: res.error ?? "读取登录终端输出失败",
              }
            : prev,
        );
        return;
      }
      const snap = res.response.terminalSession;
      setAuthTerminal((prev) => {
        if (!prev || prev.loginSessionId !== activeLoginSessionId) return prev;
        return {
          ...prev,
          state: snap.state,
          output: mergeAuthTerminalOutput(prev.output, snap, true),
          outputSeq: snap.outputSeq,
          exitCode: snap.exitCode,
          errorMessage: snap.errorMessage,
        };
      });
      if (snap.state === "running") {
        schedule();
      } else if (snap.state === "exited" && snap.exitCode === 0) {
        const targetEngineId =
          res.response.authStatus?.engineId ||
          snap.engineId ||
          current.engineId;
        if (targetEngineId) {
          const driverId = targetEngineId.replace(/^acp:/u, "").trim();
          setAuthNoticeByEngine((prev) => ({
            ...prev,
            [driverId]: {
              tone: "ok",
              text: "登录成功，已自动刷新状态与额度。",
            },
          }));
        }
      }
    };

    schedule();
    return () => {
      cancelled = true;
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, [activeLoginSessionId, activeLoginState, bridge, hostOffline, nodeId]);

  // Auto-scroll login terminal output to bottom on new chunks.
  useEffect(() => {
    const el = terminalOutputRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [authTerminal?.output]);

  const openExternalSafely = useCallback(
    (rawUrl: string) => {
      const check = sanitizeExternalElicitationUrl(rawUrl);
      if (!check.safe || !check.url) return;
      if (bridge.openExternalUrl) {
        void bridge.openExternalUrl(check.url);
      }
    },
    [bridge],
  );

  const copyCommand = async (key: string, text: string) => {
    await writeClipboardText(text);
    setCopiedKey(key);
    window.setTimeout(
      () => setCopiedKey((cur) => (cur === key ? null : cur)),
      1600,
    );
  };

  const handleToggleMcpServer = async (
    engine: ExternalEngineInfo,
    serverName: string,
    currentSelected: readonly string[],
    nextChecked: boolean,
  ) => {
    if (!bridge.setEngineMcpDefaults || hostOffline) return;
    if (mcpSavingByEngine[engine.id]) return;
    const reqNodeId = nodeId;
    const nextNames = nextChecked
      ? [...new Set([...currentSelected, serverName])]
      : currentSelected.filter((name) => name !== serverName);

    setMcpDraftByEngine((prev) => ({ ...prev, [engine.id]: nextNames }));
    setMcpSavingByEngine((prev) => ({ ...prev, [engine.id]: true }));
    setMcpErrorByEngine((prev) => {
      if (!(engine.id in prev)) return prev;
      const next = { ...prev };
      delete next[engine.id];
      return next;
    });
    try {
      const res = await bridge.setEngineMcpDefaults(
        reqNodeId,
        `acp:${engine.id}`,
        nextNames,
      );
      if (nodeIdRef.current !== reqNodeId) return;
      if (!res.ok) {
        setMcpDraftByEngine((prev) => {
          const next = { ...prev };
          delete next[engine.id];
          return next;
        });
        setMcpErrorByEngine((prev) => ({
          ...prev,
          [engine.id]:
            res.error ?? res.response?.message ?? "保存默认 MCP 配置失败",
        }));
        return;
      }
      const savedNames = res.response?.serverNames ?? nextNames;
      setMcpDraftByEngine((prev) => {
        const next = { ...prev };
        delete next[engine.id];
        return next;
      });
      setFallbackMcpCatalog((prev) => {
        if (!prev) return prev;
        const canonicalKey = `acp:${engine.id}`;
        const prevState = prev.engines[canonicalKey] ?? prev.engines[engine.id];
        const nextMax =
          res.response?.maxMcpSchemaBytes ?? prevState?.maxMcpSchemaBytes;
        return {
          ...prev,
          engines: {
            ...prev.engines,
            [canonicalKey]: {
              ...(nextMax !== undefined ? { maxMcpSchemaBytes: nextMax } : {}),
              defaultServerNames: [...savedNames],
            },
          },
        };
      });
    } catch (err) {
      if (nodeIdRef.current !== reqNodeId) return;
      setMcpDraftByEngine((prev) => {
        const next = { ...prev };
        delete next[engine.id];
        return next;
      });
      setMcpErrorByEngine((prev) => ({
        ...prev,
        [engine.id]: err instanceof Error ? err.message : "保存默认 MCP 配置失败",
      }));
    } finally {
      if (nodeIdRef.current === reqNodeId) {
        setMcpSavingByEngine((prev) => ({ ...prev, [engine.id]: false }));
      }
    }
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

  const handleRefreshAuthStatus = async (engine: ExternalEngineInfo) => {
    if (!bridge.getEngineAuthStatus || busyId || hostOffline) return;
    const reqNodeId = nodeId;
    setBusyId(`auth-status:${engine.id}`);
    setError(null);
    try {
      const res = await bridge.getEngineAuthStatus(reqNodeId, engine.id, true);
      if (nodeIdRef.current !== reqNodeId) return;
      if (!res.ok) {
        setAuthNoticeByEngine((prev) => ({
          ...prev,
          [engine.id]: {
            tone: "error",
            text: res.error ?? "刷新登录状态失败",
          },
        }));
        return;
      }
      if (res.status?.state === "authenticated") {
        setPendingAgentAuthByEngine((prev) => {
          const next = { ...prev };
          delete next[engine.id];
          return next;
        });
        setAuthNoticeByEngine((prev) => ({
          ...prev,
          [engine.id]: { tone: "ok", text: "已确认登录状态。" },
        }));
      } else if (res.supported === false) {
        setAuthNoticeByEngine((prev) => ({
          ...prev,
          [engine.id]: {
            tone: "info",
            text: "当前宿主节点暂不支持在线检测登录态。",
          },
        }));
      } else if (res.status?.errorMessage) {
        setAuthNoticeByEngine((prev) => ({
          ...prev,
          [engine.id]: { tone: "error", text: res.status!.errorMessage! },
        }));
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleAuthenticate = async (
    engine: ExternalEngineInfo,
    method: HostEngineAuthMethod,
  ) => {
    if (!bridge.authenticateEngine || busyId || hostOffline) return;
    const reqNodeId = nodeId;
    setBusyId(`auth:${engine.id}`);
    setError(null);
    setAuthNoticeByEngine((prev) => {
      const next = { ...prev };
      delete next[engine.id];
      return next;
    });
    try {
      const res = await bridge.authenticateEngine(reqNodeId, engine.id, method.id);
      if (nodeIdRef.current !== reqNodeId) return;
      if (!res.ok || !res.response) {
        setAuthNoticeByEngine((prev) => ({
          ...prev,
          [engine.id]: {
            tone: "error",
            text: res.error ?? "发起登录失败",
          },
        }));
        return;
      }
      const data = res.response;
      if (!data.supported) {
        setCmdFallbackOpen((prev) => ({ ...prev, [engine.id]: true }));
        setAuthNoticeByEngine((prev) => ({
          ...prev,
          [engine.id]: {
            tone: "info",
            text:
              data.message ||
              "当前宿主节点不支持应用内一键登录，请复制命令在终端执行。",
          },
        }));
        return;
      }
      if (data.mode === "terminal" && data.terminalSession) {
        const snap = data.terminalSession;
        setPendingAgentAuthByEngine((prev) => {
          const next = { ...prev };
          delete next[engine.id];
          return next;
        });
        setTerminalInput("");
        setAuthTerminal({
          engineId: engine.id,
          loginSessionId: snap.loginSessionId,
          methodId: snap.methodId || method.id,
          state: snap.state,
          output: mergeAuthTerminalOutput("", snap, false),
          outputSeq: snap.outputSeq,
          exitCode: snap.exitCode,
          errorMessage: snap.errorMessage,
        });
        return;
      }
      if (data.verificationUrl) {
        const checked = sanitizeExternalElicitationUrl(data.verificationUrl);
        if (checked.safe && checked.url) {
          setPendingAgentAuthByEngine((prev) => ({
            ...prev,
            [engine.id]: {
              verificationUrl: checked.url,
              message: data.message,
            },
          }));
          return;
        }
      }
      if (data.ok && data.status?.state === "authenticated") {
        setPendingAgentAuthByEngine((prev) => {
          const next = { ...prev };
          delete next[engine.id];
          return next;
        });
        setAuthNoticeByEngine((prev) => ({
          ...prev,
          [engine.id]: {
            tone: "ok",
            text: data.message || "登录成功，已自动刷新状态与额度。",
          },
        }));
      } else if (!data.ok) {
        setAuthNoticeByEngine((prev) => ({
          ...prev,
          [engine.id]: {
            tone: "error",
            text: data.message || "登录未完成，请重试或复制命令手动登录。",
          },
        }));
      } else if (data.message) {
        setAuthNoticeByEngine((prev) => ({
          ...prev,
          [engine.id]: { tone: "info", text: data.message! },
        }));
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleLogout = async (engine: ExternalEngineInfo) => {
    if (!bridge.logoutEngine || busyId || hostOffline) return;
    const reqNodeId = nodeId;
    setBusyId(`logout:${engine.id}`);
    setError(null);
    setAuthNoticeByEngine((prev) => {
      const next = { ...prev };
      delete next[engine.id];
      return next;
    });
    try {
      const res = await bridge.logoutEngine(reqNodeId, engine.id);
      if (nodeIdRef.current !== reqNodeId) return;
      if (!res.ok) {
        setAuthNoticeByEngine((prev) => ({
          ...prev,
          [engine.id]: {
            tone: "error",
            text:
              res.code === "ENGINE_BUSY"
                ? "该引擎有正在运行的会话，请先停止会话后再退出登录"
                : (res.error ?? "退出登录失败"),
          },
        }));
        return;
      }
      if (res.response && !res.response.ok) {
        setAuthNoticeByEngine((prev) => ({
          ...prev,
          [engine.id]: {
            tone: "error",
            text: res.response!.message ?? "退出登录失败",
          },
        }));
        return;
      }
      setPendingAgentAuthByEngine((prev) => {
        const next = { ...prev };
        delete next[engine.id];
        return next;
      });
      if (authTerminal?.engineId === engine.id) {
        setAuthTerminal(null);
      }
      setAuthNoticeByEngine((prev) => ({
        ...prev,
        [engine.id]: { tone: "info", text: "已退出登录并清除旧配额缓存。" },
      }));
    } finally {
      setPendingConfirm((cur) => (cur?.engineId === engine.id ? null : cur));
      setBusyId(null);
    }
  };

  const handleSendTerminalInput = async () => {
    if (
      !authTerminal ||
      authTerminal.state !== "running" ||
      !bridge.writeAuthTerminal ||
      terminalSending
    ) {
      return;
    }
    const reqNodeId = nodeId;
    const targetSessionId = authTerminal.loginSessionId;
    const payload = `${terminalInput}\n`;
    setTerminalSending(true);
    try {
      const res = await bridge.writeAuthTerminal(
        reqNodeId,
        targetSessionId,
        payload,
      );
      if (nodeIdRef.current !== reqNodeId) return;
      if (res.ok && res.response) {
        const snap = res.response.terminalSession;
        setTerminalInput("");
        setAuthTerminal((prev) => {
          if (!prev || prev.loginSessionId !== snap.loginSessionId) return prev;
          // Server write() returns an empty delta at latest outputSeq; keep prev.outputSeq
          // when snap.output is empty so the next poll fetches any unread intermediate chunks.
          const hasOutput = snap.output.length > 0;
          return {
            ...prev,
            state: snap.state,
            output: hasOutput
              ? mergeAuthTerminalOutput(prev.output, snap, true)
              : prev.output,
            outputSeq: hasOutput ? snap.outputSeq : prev.outputSeq,
            exitCode: snap.exitCode,
            errorMessage: snap.errorMessage,
          };
        });
      } else if (!res.ok) {
        setAuthTerminal((prev) =>
          prev && prev.loginSessionId === targetSessionId
            ? { ...prev, errorMessage: res.error ?? "向登录终端发送输入失败" }
            : prev,
        );
      }
    } finally {
      setTerminalSending(false);
    }
  };

  const handleCancelTerminal = async () => {
    if (!authTerminal || !bridge.cancelAuthTerminal) return;
    const reqNodeId = nodeId;
    const targetSessionId = authTerminal.loginSessionId;
    const res = await bridge.cancelAuthTerminal(reqNodeId, targetSessionId);
    if (nodeIdRef.current !== reqNodeId) return;
    if (res.ok && res.response) {
      const snap = res.response.terminalSession;
      setAuthTerminal((prev) => {
        if (!prev || prev.loginSessionId !== snap.loginSessionId) return prev;
        // Server cancel() returns the full retained buffer (not an afterSeq delta).
        const nextOutput =
          snap.output.length > 0
            ? mergeAuthTerminalOutput(prev.output, snap, false)
            : prev.output;
        return {
          ...prev,
          state: snap.state,
          output: nextOutput,
          outputSeq: Math.max(prev.outputSeq, snap.outputSeq),
          exitCode: snap.exitCode,
          errorMessage: snap.errorMessage,
        };
      });
    } else {
      setAuthTerminal((prev) =>
        prev && prev.loginSessionId === targetSessionId
          ? {
              ...prev,
              state: "cancelled",
              errorMessage: res.error ?? "已取消登录",
            }
          : prev,
      );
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
                  disabled={probing || loading || hostOffline}
                  onClick={() => void loadEngines(true)}
                >
                  <RefreshCw size={12} />
                  <span>{probing ? "检测中…" : "检测节点已安装引擎"}</span>
                </button>
                <button
                  type="button"
                  className="st-ghost-btn"
                  disabled={hostOffline}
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
                const meta = statusMeta(engine);
                const isAdvOpen = Boolean(advPathOpen[engine.id]);
                const pathDraft =
                  pathDrafts[engine.id] ?? engine.commandOverride ?? "";
                const authMethods: readonly HostEngineAuthMethod[] =
                  engine.authStatus?.authMethods &&
                  engine.authStatus.authMethods.length > 0
                    ? engine.authStatus.authMethods
                    : (engine.authMethods ?? []);
                const selectedMethodId =
                  selectedMethodByEngine[engine.id] ?? authMethods[0]?.id;
                const selectedMethod =
                  authMethods.find((m) => m.id === selectedMethodId) ??
                  authMethods[0];
                const loginCmd = buildDynamicLoginCommand(
                  engine,
                  selectedMethod,
                );
                const accountBadge = formatAuthAccountBadge(engine.authStatus);
                const accountTooltip = formatAuthAccountTooltip(
                  engine.authStatus,
                );
                const engineTerminal =
                  authTerminal?.engineId === engine.id ? authTerminal : null;
                const terminalRunning = engineTerminal?.state === "running";
                const terminalUrls = engineTerminal
                  ? extractSafeAuthUrls(engineTerminal.output)
                  : [];
                const pendingAgentAuth = pendingAgentAuthByEngine[engine.id];
                const authNotice = authNoticeByEngine[engine.id];
                const isAuthenticated =
                  engine.authStatus?.state === "authenticated";
                const isUnauthenticated =
                  engine.status === "auth_required" ||
                  engine.authStatus?.state === "unauthenticated";
                const canLogout = Boolean(
                  bridge.logoutEngine &&
                    engine.capabilities?.supportsLogout === true &&
                    (isAuthenticated || engine.status === "ready"),
                );
                const isAuthBusy =
                  busyId === `auth:${engine.id}` ||
                  busyId === `logout:${engine.id}` ||
                  busyId === `auth-status:${engine.id}`;
                const loginDisabled =
                  hostOffline ||
                  loading ||
                  busyId !== null ||
                  terminalRunning ||
                  !bridge.authenticateEngine;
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
                    ref={(el) => {
                      cardRefs.current[engine.id] = el;
                    }}
                    className={`st-provider-card ${expanded ? "expanded" : ""}`}
                    data-testid={`external-engine-card-${engine.id}`}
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
                      <span className="st-row-ctrl st-engine-head-left">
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
                        {accountBadge && (
                          <span
                            className="st-pill st-auth-account-pill"
                            title={accountTooltip ?? accountBadge}
                            data-testid={`engine-account-badge-${engine.id}`}
                          >
                            {accountBadge}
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
                                <button
                                  type="button"
                                  className="st-ghost-btn"
                                  onClick={() =>
                                    openExternalSafely(engine.verificationUrl!)
                                  }
                                >
                                  <ExternalLink size={12} />
                                  <span>打开官方说明</span>
                                </button>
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

                        {engine.status !== "not_installed" && (
                          <div
                            className="st-auth-panel"
                            data-testid={`engine-auth-panel-${engine.id}`}
                          >
                            <div className="st-auth-panel-head">
                              <div className="st-row-ctrl">
                                <KeyRound size={12} aria-hidden="true" />
                                <span className="st-row-label">
                                  节点账号与登录态
                                </span>
                                {isAuthenticated && accountBadge ? (
                                  <span
                                    className="st-pill online st-auth-account-pill"
                                    title={accountTooltip ?? accountBadge}
                                  >
                                    {accountBadge}
                                  </span>
                                ) : isUnauthenticated ? (
                                  <span className="st-pill degraded">
                                    待登录
                                  </span>
                                ) : null}
                              </div>
                              {engine.capabilities?.supportsAuthStatus &&
                                bridge.getEngineAuthStatus && (
                                  <button
                                    type="button"
                                    className="st-ghost-btn"
                                    disabled={hostOffline || isAuthBusy}
                                    data-testid={`engine-auth-refresh-${engine.id}`}
                                    onClick={() =>
                                      void handleRefreshAuthStatus(engine)
                                    }
                                  >
                                    <RefreshCw size={11} />
                                    <span>
                                      {busyId === `auth-status:${engine.id}`
                                        ? "检查中…"
                                        : "刷新登录状态"}
                                    </span>
                                  </button>
                                )}
                            </div>

                            {authMethods.length > 0 ? (
                              <>
                                {authMethods.length > 1 && (
                                  <div
                                    className="st-auth-method-pills"
                                    role="radiogroup"
                                    aria-label="选择登录方式"
                                  >
                                    {authMethods.map((method) => {
                                      const active =
                                        selectedMethod?.id === method.id;
                                      return (
                                        <button
                                          key={method.id}
                                          type="button"
                                          role="radio"
                                          aria-checked={active}
                                          className={`st-model-chip ${active ? "active" : ""}`}
                                          title={
                                            method.description || method.name
                                          }
                                          onClick={() =>
                                            setSelectedMethodByEngine(
                                              (prev) => ({
                                                ...prev,
                                                [engine.id]: method.id,
                                              }),
                                            )
                                          }
                                        >
                                          {method.type === "terminal" && (
                                            <Terminal size={11} />
                                          )}
                                          <span>{method.name}</span>
                                        </button>
                                      );
                                    })}
                                  </div>
                                )}

                                {selectedMethod && (
                                  <div className="st-auth-action-row">
                                    <button
                                      type="button"
                                      className={
                                        isAuthenticated
                                          ? "st-ghost-btn"
                                          : "btn-primary st-btn-sm"
                                      }
                                      disabled={loginDisabled}
                                      data-testid={`engine-login-btn-${engine.id}`}
                                      onClick={() =>
                                        void handleAuthenticate(
                                          engine,
                                          selectedMethod,
                                        )
                                      }
                                    >
                                      {selectedMethod.type === "terminal" ? (
                                        <Terminal size={12} />
                                      ) : (
                                        <KeyRound size={12} />
                                      )}
                                      <span>
                                        {busyId === `auth:${engine.id}`
                                          ? "启动登录中…"
                                          : selectedMethod.type === "terminal"
                                            ? "在终端中一键登录"
                                            : "一键登录"}
                                      </span>
                                    </button>
                                    <button
                                      type="button"
                                      className="st-ghost-btn"
                                      data-testid={`engine-copy-login-cmd-${engine.id}`}
                                      onClick={() => {
                                        setCmdFallbackOpen((prev) => ({
                                          ...prev,
                                          [engine.id]: true,
                                        }));
                                        void copyCommand(
                                          `login:${engine.id}`,
                                          loginCmd,
                                        );
                                      }}
                                    >
                                      {copiedKey === `login:${engine.id}` ? (
                                        <Check size={12} />
                                      ) : (
                                        <Copy size={12} />
                                      )}
                                      <span>
                                        {copiedKey === `login:${engine.id}`
                                          ? "已复制命令"
                                          : "复制命令"}
                                      </span>
                                    </button>
                                  </div>
                                )}

                                {(cmdFallbackOpen[engine.id] ||
                                  isUnauthenticated) && (
                                  <div className="st-auth-cmd-fallback">
                                    <code className="mono">{loginCmd}</code>
                                  </div>
                                )}
                              </>
                            ) : !engine.capabilities?.supportsAuthStatus ? (
                              <div
                                className="st-muted"
                                data-testid={`engine-self-managed-auth-${engine.id}`}
                              >
                                由外部 CLI 自行管理登录态
                              </div>
                            ) : isUnauthenticated ? (
                              <div className="st-auth-cmd-fallback">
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
                            ) : null}

                            {pendingAgentAuth?.verificationUrl && (
                              <div
                                className="st-auth-agent-handoff"
                                data-testid={`engine-agent-handoff-${engine.id}`}
                              >
                                <div className="st-row-ctrl">
                                  <button
                                    type="button"
                                    className="btn-primary st-btn-sm"
                                    onClick={() =>
                                      openExternalSafely(
                                        pendingAgentAuth.verificationUrl!,
                                      )
                                    }
                                  >
                                    <span>在浏览器中打开登录页</span>
                                    <ExternalLink size={11} />
                                  </button>
                                  {bridge.getEngineAuthStatus && (
                                    <button
                                      type="button"
                                      className="st-ghost-btn"
                                      disabled={hostOffline || isAuthBusy}
                                      onClick={() =>
                                        void handleRefreshAuthStatus(engine)
                                      }
                                    >
                                      <RefreshCw size={11} />
                                      <span>刷新登录状态</span>
                                    </button>
                                  )}
                                </div>
                                <div className="st-muted">
                                  {pendingAgentAuth.message ||
                                    "等待外部登录确认…"}
                                </div>
                              </div>
                            )}

                            {engineTerminal && (
                              <div
                                className="st-auth-terminal"
                                data-testid={`engine-auth-terminal-${engine.id}`}
                              >
                                <div className="st-auth-terminal-head">
                                  <span className="st-row-ctrl">
                                    <Terminal size={12} aria-hidden="true" />
                                    <span className="st-row-label">
                                      受控登录终端
                                    </span>
                                    <span
                                      className={`st-pill ${
                                        engineTerminal.state === "running"
                                          ? "connecting"
                                          : engineTerminal.state === "exited" &&
                                              engineTerminal.exitCode === 0
                                            ? "online"
                                            : "degraded"
                                      }`}
                                    >
                                      {engineTerminal.state === "running"
                                        ? "运行中…"
                                        : engineTerminal.state === "exited" &&
                                            engineTerminal.exitCode === 0
                                          ? "已完成"
                                          : engineTerminal.state === "cancelled"
                                            ? "已取消"
                                            : engineTerminal.exitCode != null
                                              ? `已退出 (${engineTerminal.exitCode})`
                                              : "失败"}
                                    </span>
                                  </span>
                                  <div className="st-row-ctrl">
                                    {engineTerminal.state === "running" ? (
                                      <button
                                        type="button"
                                        className="st-ghost-btn danger"
                                        data-testid="auth-terminal-cancel-btn"
                                        onClick={() =>
                                          void handleCancelTerminal()
                                        }
                                      >
                                        <Square size={10} />
                                        <span>取消</span>
                                      </button>
                                    ) : (
                                      <button
                                        type="button"
                                        className="st-ghost-btn"
                                        data-testid="auth-terminal-close-btn"
                                        onClick={() => setAuthTerminal(null)}
                                      >
                                        <X size={11} />
                                        <span>关闭</span>
                                      </button>
                                    )}
                                  </div>
                                </div>

                                <pre
                                  ref={terminalOutputRef}
                                  className="st-auth-terminal-output mono"
                                  data-testid="auth-terminal-output"
                                >
                                  {engineTerminal.output ||
                                    (engineTerminal.state === "running"
                                      ? "正在等待登录命令输出…"
                                      : "（无输出）")}
                                </pre>

                                {terminalUrls.length > 0 && (
                                  <div className="st-auth-terminal-urls">
                                    {terminalUrls.map((url) => (
                                      <button
                                        key={url}
                                        type="button"
                                        className="st-ghost-btn st-auth-url-btn"
                                        title={url}
                                        data-testid="auth-terminal-open-url-btn"
                                        onClick={() => openExternalSafely(url)}
                                      >
                                        <ExternalLink size={11} />
                                        <span className="st-auth-url-label">
                                          打开登录链接
                                        </span>
                                      </button>
                                    ))}
                                  </div>
                                )}

                                {engineTerminal.state === "running" && (
                                  <div className="st-auth-terminal-input-row">
                                    <input
                                      type="text"
                                      className="st-input st-input-grow mono"
                                      value={terminalInput}
                                      disabled={terminalSending || hostOffline}
                                      placeholder="输入授权码或按 Enter 发送确认…"
                                      aria-label="登录终端输入"
                                      onChange={(e) =>
                                        setTerminalInput(e.target.value)
                                      }
                                      onKeyDown={(e) => {
                                        if (
                                          e.nativeEvent.isComposing ||
                                          e.keyCode === 229
                                        ) {
                                          return;
                                        }
                                        if (e.key === "Enter") {
                                          e.preventDefault();
                                          void handleSendTerminalInput();
                                        }
                                      }}
                                    />
                                    <button
                                      type="button"
                                      className="btn-secondary st-btn-sm"
                                      disabled={terminalSending || hostOffline}
                                      onClick={() =>
                                        void handleSendTerminalInput()
                                      }
                                    >
                                      <Send size={11} />
                                      <span>发送</span>
                                    </button>
                                  </div>
                                )}

                                {engineTerminal.state === "exited" &&
                                  engineTerminal.exitCode === 0 && (
                                    <div
                                      className="st-auth-terminal-banner ok"
                                      role="status"
                                    >
                                      <Check size={12} />
                                      <span>登录成功，已自动刷新状态与额度。</span>
                                    </div>
                                  )}

                                {engineTerminal.state !== "running" &&
                                  !(
                                    engineTerminal.state === "exited" &&
                                    engineTerminal.exitCode === 0
                                  ) && (
                                    <div
                                      className="st-auth-terminal-banner error"
                                      role="alert"
                                    >
                                      <span>
                                        {engineTerminal.errorMessage ||
                                          (engineTerminal.state === "cancelled"
                                            ? "已取消本次终端登录。"
                                            : `登录命令未能完成（退出码 ${engineTerminal.exitCode ?? "未知"}）。`)}
                                      </span>
                                    </div>
                                  )}
                              </div>
                            )}

                            {authNotice && (
                              <div
                                className={
                                  authNotice.tone === "error"
                                    ? "st-error"
                                    : authNotice.tone === "ok"
                                      ? "st-saved-badge"
                                      : "st-muted"
                                }
                                role={
                                  authNotice.tone === "error"
                                    ? "alert"
                                    : "status"
                                }
                                data-testid={`engine-auth-notice-${engine.id}`}
                              >
                                {authNotice.tone === "ok" && (
                                  <Check size={12} />
                                )}
                                <span>{authNotice.text}</span>
                              </div>
                            )}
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
                                <button
                                  type="button"
                                  className="st-ghost-btn"
                                  onClick={() =>
                                    openExternalSafely(engine.installDocsUrl!)
                                  }
                                >
                                  <ExternalLink size={12} />
                                  <span>官方安装文档</span>
                                </button>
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

                        {shouldShowEngineMcpSection(
                          mcpServers,
                          engine.capabilities,
                        ) &&
                          (() => {
                            const engineMcpState = resolveEngineMcpState(
                              mcpCatalog,
                              engine,
                            );
                            const selectedNames =
                              mcpDraftByEngine[engine.id] ??
                              engineMcpState.defaultServerNames;
                            const selectedSet = new Set(selectedNames);
                            const maxBytes = engineMcpState.maxMcpSchemaBytes;
                            const budget = evaluateMcpBudget(
                              mcpServers,
                              selectedNames,
                              maxBytes,
                            );
                            const isMcpOpen =
                              mcpSectionOpen[engine.id] ?? true;
                            const isMcpSaving = Boolean(
                              mcpSavingByEngine[engine.id],
                            );
                            const mcpInlineError = mcpErrorByEngine[engine.id];
                            const barPct =
                              budget.ratio !== undefined
                                ? Math.min(100, Math.max(0, budget.ratio * 100))
                                : 0;

                            return (
                              <div
                                className="st-mcp-section"
                                data-testid={`engine-mcp-section-${engine.id}`}
                              >
                                <button
                                  type="button"
                                  className="st-hidden-toggle st-mcp-toggle"
                                  aria-expanded={isMcpOpen}
                                  data-testid={`engine-mcp-toggle-${engine.id}`}
                                  onClick={() =>
                                    setMcpSectionOpen((prev) => ({
                                      ...prev,
                                      [engine.id]: !(prev[engine.id] ?? true),
                                    }))
                                  }
                                >
                                  {isMcpOpen ? (
                                    <ChevronDown size={12} />
                                  ) : (
                                    <ChevronRight size={12} />
                                  )}
                                  <span>
                                    附加 MCP 工具（已选 {budget.selectedCount}/
                                    {budget.totalCount}）
                                  </span>
                                  {isMcpSaving && (
                                    <span className="st-muted">保存中…</span>
                                  )}
                                </button>

                                {isMcpOpen && (
                                  <div className="st-mcp-body">
                                    {maxBytes !== undefined && maxBytes > 0 && (
                                      <div
                                        className={`st-mcp-budget level-${budget.level}`}
                                        data-testid={`engine-mcp-budget-${engine.id}`}
                                        data-budget-level={budget.level}
                                      >
                                        <div className="st-mcp-budget-head">
                                          <span className="st-muted">
                                            工具 Schema 估算预算
                                          </span>
                                          <span className="st-mcp-budget-val mono">
                                            {formatBytesKb(
                                              budget.totalEstimatedBytes,
                                              { approximate: true },
                                            )}{" "}
                                            / {formatBytesKb(maxBytes)}
                                            {budget.hasUnknownSize
                                              ? " · 含未知大小"
                                              : ""}
                                          </span>
                                        </div>
                                        <div
                                          className="st-mcp-budget-track"
                                          role="progressbar"
                                          aria-label="MCP 工具体积预算"
                                          aria-valuemin={0}
                                          aria-valuemax={maxBytes}
                                          aria-valuenow={Math.min(
                                            budget.totalEstimatedBytes,
                                            maxBytes,
                                          )}
                                        >
                                          <div
                                            className={`st-mcp-budget-fill level-${budget.level}`}
                                            style={{ width: `${barPct}%` }}
                                          />
                                        </div>
                                        {budget.level === "exceeded" && (
                                          <div
                                            className="st-mcp-budget-alert"
                                            role="alert"
                                            data-testid={`engine-mcp-exceeded-${engine.id}`}
                                          >
                                            超出{" "}
                                            {formatBytesKb(budget.overageBytes)}
                                            ，请取消部分服务（避免 -32602）
                                          </div>
                                        )}
                                      </div>
                                    )}

                                    <div className="st-mcp-list">
                                      {mcpServers.map((server) => {
                                        const transportSupported =
                                          isMcpTransportSupportedByEngine(
                                            server.transport,
                                            engine.capabilities,
                                          );
                                        const hostDisabled =
                                          server.enabled === false;
                                        const checked = selectedSet.has(
                                          server.name,
                                        );
                                        const wouldExceed =
                                          !checked &&
                                          transportSupported &&
                                          !hostDisabled &&
                                          wouldExceedMcpBudget(
                                            mcpServers,
                                            selectedNames,
                                            server.name,
                                            maxBytes,
                                          );
                                        const rowDisabled =
                                          hostOffline ||
                                          isMcpSaving ||
                                          !bridge.setEngineMcpDefaults ||
                                          (!checked &&
                                            (!transportSupported ||
                                              hostDisabled ||
                                              wouldExceed));
                                        const sizeText = formatBytesKb(
                                          server.estimatedSchemaBytes,
                                          { approximate: true },
                                        );

                                        return (
                                          <label
                                            key={server.name}
                                            className={`st-mcp-row ${rowDisabled ? "is-disabled" : ""} ${!transportSupported ? "is-unsupported" : ""}`}
                                            data-testid={`engine-mcp-row-${engine.id}-${server.name}`}
                                          >
                                            <span className="st-mcp-row-left">
                                              <MetisCheckbox
                                                className="st-mcp-checkbox"
                                                checked={checked}
                                                disabled={rowDisabled}
                                                aria-label={`默认附加 MCP 服务 ${server.name}`}
                                                onChange={(nextChecked) =>
                                                  void handleToggleMcpServer(
                                                    engine,
                                                    server.name,
                                                    selectedNames,
                                                    nextChecked,
                                                  )
                                                }
                                              />
                                              <span className="st-mcp-row-name mono">
                                                {server.name}
                                              </span>
                                              <span className="st-mcp-transport-pill mono">
                                                {server.transport}
                                              </span>
                                              {!transportSupported && (
                                                <span
                                                  className="st-mcp-row-reason"
                                                  data-testid={`engine-mcp-unsupported-${engine.id}-${server.name}`}
                                                >
                                                  当前引擎不支持{" "}
                                                  {server.transport} MCP
                                                </span>
                                              )}
                                              {transportSupported &&
                                                hostDisabled && (
                                                  <span
                                                    className="st-mcp-row-reason"
                                                    data-testid={`engine-mcp-disabled-${engine.id}-${server.name}`}
                                                  >
                                                    已在主机禁用
                                                  </span>
                                                )}
                                              {wouldExceed &&
                                                maxBytes !== undefined && (
                                                  <span
                                                    className="st-mcp-row-warn"
                                                    data-testid={`engine-mcp-warn-${engine.id}-${server.name}`}
                                                  >
                                                    勾选将超出{" "}
                                                    {formatBytesKb(maxBytes)}
                                                  </span>
                                                )}
                                            </span>
                                            <span
                                              className="st-mcp-row-size mono"
                                              data-testid={`engine-mcp-size-${engine.id}-${server.name}`}
                                            >
                                              {sizeText}
                                            </span>
                                          </label>
                                        );
                                      })}
                                    </div>

                                    {mcpInlineError && (
                                      <div
                                        className="st-error"
                                        role="alert"
                                        data-testid={`engine-mcp-error-${engine.id}`}
                                      >
                                        {mcpInlineError}
                                      </div>
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })()}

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
                                  disabled={
                                    busyId === engine.id ||
                                    busyId === `logout:${engine.id}`
                                  }
                                  aria-label={
                                    pendingConfirm.action === "disconnect"
                                      ? `确认断开外部引擎 ${engine.displayName}`
                                      : pendingConfirm.action === "logout"
                                        ? `确认退出外部引擎 ${engine.displayName} 登录`
                                        : `确认删除自定义引擎 ${engine.displayName}`
                                  }
                                  onClick={() => {
                                    if (pendingConfirm.action === "disconnect")
                                      void handleDisconnect(engine.id);
                                    else if (pendingConfirm.action === "logout")
                                      void handleLogout(engine);
                                    else void handleDeleteCustom(engine.id);
                                  }}
                                >
                                  <span>
                                    {busyId === engine.id ||
                                    busyId === `logout:${engine.id}`
                                      ? pendingConfirm.action === "disconnect"
                                        ? "断开中…"
                                        : pendingConfirm.action === "logout"
                                          ? "退出中…"
                                          : "删除中…"
                                      : pendingConfirm.action === "disconnect"
                                        ? "确认断开"
                                        : pendingConfirm.action === "logout"
                                          ? "确认退出登录"
                                          : "确认删除"}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  className="st-ghost-btn"
                                  autoFocus={
                                    pendingConfirm.action === "logout"
                                  }
                                  disabled={
                                    busyId === engine.id ||
                                    busyId === `logout:${engine.id}`
                                  }
                                  aria-label={
                                    pendingConfirm.action === "disconnect"
                                      ? `取消断开外部引擎 ${engine.displayName}`
                                      : pendingConfirm.action === "logout"
                                        ? `取消退出外部引擎 ${engine.displayName} 登录`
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
                                      disabled={quotaBusy || hostOffline}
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
                                      disabled={
                                        busyId === engine.id || hostOffline
                                      }
                                      onClick={() => void handleConnect(engine)}
                                    >
                                      <span>
                                        {busyId === engine.id
                                          ? "验证中…"
                                          : "重新验证"}
                                      </span>
                                    </button>
                                    {canLogout && (
                                      <button
                                        type="button"
                                        className="st-ghost-btn"
                                        disabled={
                                          busyId !== null || hostOffline
                                        }
                                        data-testid={`engine-logout-btn-${engine.id}`}
                                        aria-label={`退出外部引擎 ${engine.displayName} 登录`}
                                        onClick={() =>
                                          setPendingConfirm({
                                            engineId: engine.id,
                                            action: "logout",
                                          })
                                        }
                                      >
                                        <LogOut size={12} />
                                        <span>退出登录</span>
                                      </button>
                                    )}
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
                                  <>
                                    {canLogout && (
                                      <button
                                        type="button"
                                        className="st-ghost-btn"
                                        disabled={
                                          busyId !== null || hostOffline
                                        }
                                        data-testid={`engine-logout-btn-${engine.id}`}
                                        aria-label={`退出外部引擎 ${engine.displayName} 登录`}
                                        onClick={() =>
                                          setPendingConfirm({
                                            engineId: engine.id,
                                            action: "logout",
                                          })
                                        }
                                      >
                                        <LogOut size={12} />
                                        <span>退出登录</span>
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      className="btn-primary st-btn-sm"
                                      disabled={
                                        busyId === engine.id || hostOffline
                                      }
                                      onClick={() => void handleConnect(engine)}
                                    >
                                      <span>
                                        {busyId === engine.id
                                          ? "连接中…"
                                          : "连接"}
                                      </span>
                                    </button>
                                  </>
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
