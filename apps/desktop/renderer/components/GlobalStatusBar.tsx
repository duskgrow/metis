import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Folder,
  FolderOpen,
  GitBranch,
  HelpCircle,
  Layers,
  Moon,
  RefreshCw,
  Settings,
  Sun,
} from "lucide-react";
import { writeClipboardText } from "../bridge/snapshot-utils";
import { useRegisterOverlay } from "../keyboard/context";
import type {
  HostNode,
  McpServerSummary,
  SessionItem,
  ThemeMode,
  ThemePreference,
} from "../bridge/types";

export interface GlobalStatusBarProps {
  hosts: readonly HostNode[];
  activeHost: HostNode | null;
  activeSession: SessionItem | null;
  mcpServers?: readonly McpServerSummary[];
  zoomFactor: number;
  theme: ThemeMode;
  themePreference: ThemePreference;
  pendingChord: string | null;
  escStopHint: boolean;
  onSelectHost: (hostId: string) => void;
  onReconnectHost: (hostId: string) => void;
  onOpenSettings: () => void;
  onResetZoom: () => void;
  onToggleTheme: () => void;
  onSelectThemePreference: (pref: ThemePreference) => void;
  onOpenShortcuts: () => void;
}

type PopoverSlot = "host" | "workspace" | "mcp" | "theme";

const THEME_OPTIONS: readonly [ThemePreference, string][] = [
  ["light", "浅色"],
  ["dark", "深色"],
  ["system", "跟随系统"],
];

const mcpDotClass = (s: McpServerSummary["status"]) =>
  s === "connected" ? "online" : s === "connecting" ? "degraded" : "offline";

export function GlobalStatusBar({
  hosts,
  activeHost,
  activeSession,
  mcpServers,
  zoomFactor,
  theme,
  themePreference,
  pendingChord,
  escStopHint,
  onSelectHost,
  onReconnectHost,
  onOpenSettings,
  onResetZoom,
  onToggleTheme,
  onSelectThemePreference,
  onOpenShortcuts,
}: GlobalStatusBarProps) {
  const [openSlot, setOpenSlot] = useState<PopoverSlot | null>(null);
  useRegisterOverlay(openSlot !== null);
  const [copiedPath, setCopiedPath] = useState(false);
  const barRef = useRef<HTMLElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!openSlot) return;
    const onPointer = (e: MouseEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node))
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

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null)
        window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    if (openSlot !== "workspace") {
      setCopiedPath(false);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    }
  }, [openSlot, activeSession?.cwd]);

  const toggle = (slot: PopoverSlot) =>
    setOpenSlot((cur) => (cur === slot ? null : slot));
  const visibleHosts = hosts.filter((h) => h.lifecycle !== "hidden");
  const alertHosts = visibleHosts.filter((h) => h.lifecycle !== "discovered");
  const alertHost =
    alertHosts.find((h) => h.status === "offline") ??
    alertHosts.find((h) => h.status === "degraded") ??
    null;
  const hostClass = alertHost
    ? alertHost.status === "offline"
      ? "sb-host-offline"
      : "sb-host-degraded"
    : "";

  const branchName = activeSession?.branch?.trim() ?? "";
  const hasBranch = branchName.length > 0;
  const cwdPath = activeSession?.cwd?.trim() ?? "";
  const hasPath = cwdPath.length > 0;
  const canOpenDir = Boolean(
    activeSession && !activeSession.isRemote && hasPath,
  );
  const workspaceHostBadge = activeSession
    ? activeSession.isRemote
      ? activeSession.hostName || "远程"
      : "本机"
    : "";

  const handleCopyPath = async () => {
    if (!hasPath) return;
    await writeClipboardText(cwdPath);
    setCopiedPath(true);
    if (copyTimerRef.current !== null)
      window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedPath(false);
      copyTimerRef.current = null;
    }, 1500);
  };

  const handleOpenDir = () => {
    if (!canOpenDir) return;
    try {
      const result = (
        window as unknown as {
          metisDesktop?: {
            workspaces?: { openPath?: (p: string) => Promise<unknown> };
          };
        }
      ).metisDesktop?.workspaces?.openPath?.(cwdPath);
      if (result && typeof result.catch === "function") {
        void result.catch(() => undefined);
      }
    } catch {
      // Graceful no-op outside Electron or when openPath is unavailable
    }
  };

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
            className={`sb-slot ${hostClass} ${openSlot === "host" ? "open" : ""}`}
            onClick={() => toggle("host")}
            aria-expanded={openSlot === "host"}
            aria-label="节点健康状态"
          >
            {alertHost ? (
              <AlertTriangle size={12} />
            ) : (
              <span className="sb-dot online" />
            )}
            <span className="sb-truncate">
              {alertHost
                ? `${alertHost.name} · ${alertHost.status === "offline" ? "离线" : "连接异常"}`
                : (activeHost?.name ?? "本机")}
            </span>
          </button>
          {openSlot === "host" && (
            <div className="sb-popover" role="dialog" aria-label="节点列表">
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
                    <span className={`sb-dot ${h.status}`} />
                    <span className="sb-truncate">{h.name}</span>
                  </button>
                  {h.status !== "online" && (
                    <button
                      type="button"
                      className="sb-pop-action"
                      onClick={() => {
                        onReconnectHost(h.id);
                        setOpenSlot(null);
                      }}
                    >
                      <RefreshCw size={10} />
                      重连
                    </button>
                  )}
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

        {activeSession && (
          <div className="sb-anchor">
            <button
              type="button"
              className={`sb-slot sb-workspace-trigger ${openSlot === "workspace" ? "open" : ""}`}
              onClick={() => toggle("workspace")}
              aria-expanded={openSlot === "workspace"}
              aria-label="工作区详情"
              title={
                hasBranch
                  ? `${activeSession.project} · ${branchName}`
                  : activeSession.project
              }
            >
              {hasBranch ? (
                <GitBranch size={11} className="sb-slot-lead-icon" />
              ) : (
                <Folder size={11} className="sb-slot-lead-icon" />
              )}
              <span className="sb-workspace-label">
                <span className="sb-workspace-project">
                  {activeSession.project}
                </span>
                {hasBranch && (
                  <>
                    <span
                      className="sb-workspace-sep sb-shed-2"
                      aria-hidden="true"
                    >
                      ·
                    </span>
                    <span className="sb-workspace-branch mono sb-shed-2">
                      {branchName}
                    </span>
                  </>
                )}
              </span>
            </button>
            {openSlot === "workspace" && (
              <div
                className="sb-popover sb-popover-workspace"
                role="dialog"
                aria-label="工作区详情"
              >
                <div className="sb-pop-head">
                  <span className="sb-pop-title">工作区</span>
                  <span
                    className="sb-ws-host-badge"
                    title={activeSession.hostName || workspaceHostBadge}
                  >
                    {workspaceHostBadge}
                  </span>
                </div>
                <div className="sb-ws-meta-list">
                  <div className="sb-ws-field">
                    <span className="sb-ws-label">项目</span>
                    <span className="sb-ws-value" title={activeSession.project}>
                      {activeSession.project}
                    </span>
                  </div>
                  <div className="sb-ws-field">
                    <span className="sb-ws-label">分支</span>
                    {hasBranch ? (
                      <span
                        className="sb-ws-branch-pill mono"
                        title={branchName}
                      >
                        <GitBranch size={10} className="sb-ws-branch-icon" />
                        <span className="sb-ws-branch-text">{branchName}</span>
                      </span>
                    ) : (
                      <span className="sb-ws-empty">非 Git 仓库</span>
                    )}
                  </div>
                </div>
                <div className="sb-pop-sep" />
                <div className="sb-ws-path-section">
                  <div className="sb-ws-path-head">
                    <span className="sb-ws-label">路径</span>
                    <div className="sb-ws-actions">
                      {hasPath && (
                        <button
                          type="button"
                          className={`sb-ws-action-btn ${copiedPath ? "copied" : ""}`}
                          onClick={() => void handleCopyPath()}
                          aria-label={copiedPath ? "已复制路径" : "复制路径"}
                        >
                          {copiedPath ? (
                            <Check size={11} />
                          ) : (
                            <Copy size={11} />
                          )}
                          <span>{copiedPath ? "已复制" : "复制路径"}</span>
                        </button>
                      )}
                      {canOpenDir && (
                        <button
                          type="button"
                          className="sb-ws-action-btn"
                          onClick={handleOpenDir}
                          aria-label="打开目录"
                        >
                          <FolderOpen size={11} />
                          <span>打开目录</span>
                        </button>
                      )}
                    </div>
                  </div>
                  <div
                    className={`sb-ws-path-box mono ${hasPath ? "" : "empty"}`}
                    data-selectable={hasPath ? "true" : undefined}
                  >
                    {hasPath ? cwdPath : "未设置工作路径"}
                  </div>
                </div>
              </div>
            )}
          </div>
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
        {zoomPct !== 100 && (
          <button
            type="button"
            className="sb-slot mono sb-zoom-badge"
            onClick={onResetZoom}
            title="点击重置缩放至 100%"
          >
            {zoomPct}%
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
