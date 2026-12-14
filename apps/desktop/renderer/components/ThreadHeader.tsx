import { useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  Check,
  ChevronDown,
  Copy,
  Download,
  FileDiff,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitFork,
  MoreHorizontal,
  Server,
} from "lucide-react";
import { writeClipboardText } from "../bridge/snapshot-utils";
import type { HostNode, ReadingDensity, SessionItem } from "../bridge/types";
import { useRegisterOverlay } from "../keyboard/context";

interface ThreadHeaderProps {
  session: SessionItem;
  hosts?: readonly HostNode[];
  sidebarOpen: boolean;
  diffPanelOpen?: boolean;
  workspaceHighlightNonce?: number;
  density: ReadingDensity;
  onChangeDensity: (d: ReadingDensity) => void;
  onRenameSession: (id: string, title: string) => void;
  onArchiveToggle: (id: string) => void;
  onExportMarkdown?: (id: string) => void;
  onOpenDiff?: () => void;
  onSwitchWorkspace?: (hostId: string, project: string) => void;
  onPickProjectFolder?: (hostId: string) => void;
}

export function ThreadHeader({
  session,
  hosts = [],
  sidebarOpen,
  diffPanelOpen = false,
  workspaceHighlightNonce = 0,
  density,
  onChangeDensity,
  onRenameSession,
  onArchiveToggle,
  onExportMarkdown,
  onOpenDiff,
  onSwitchWorkspace,
  onPickProjectFolder,
}: ThreadHeaderProps) {
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const [wsOpen, setWsOpen] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [wsPulsing, setWsPulsing] = useState(false);
  useRegisterOverlay(menuOpen || wsOpen);
  const [exported, setExported] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const wsRef = useRef<HTMLDivElement | null>(null);
  const exportTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const pulseTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (exportTimerRef.current !== null)
        window.clearTimeout(exportTimerRef.current);
      if (copyTimerRef.current !== null)
        window.clearTimeout(copyTimerRef.current);
      if (pulseTimerRef.current !== null)
        window.clearTimeout(pulseTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    setEditingTitle(false);
    setMenuOpen(false);
    setWsOpen(false);
    setCopiedPath(false);
  }, [session.id]);

  useEffect(() => {
    if (!wsOpen) {
      setCopiedPath(false);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    }
  }, [wsOpen, session.cwd]);

  useEffect(() => {
    if (workspaceHighlightNonce <= 0) return;
    setWsPulsing(true);
    if (pulseTimerRef.current !== null)
      window.clearTimeout(pulseTimerRef.current);
    pulseTimerRef.current = window.setTimeout(() => {
      pulseTimerRef.current = null;
      setWsPulsing(false);
    }, 950);
  }, [workspaceHighlightNonce]);

  useEffect(() => {
    if (!menuOpen && !wsOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (menuOpen && menuRef.current && !menuRef.current.contains(target)) {
        setMenuOpen(false);
      }
      if (wsOpen && wsRef.current && !wsRef.current.contains(target)) {
        setWsOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setMenuOpen(false);
        setWsOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [menuOpen, wsOpen]);

  const isDraft = Boolean(session.isDraft);
  const branchName = session.branch?.trim() ?? "";
  const hasBranch = branchName.length > 0;
  const cwdPath = session.cwd?.trim() ?? "";
  const hasPath = cwdPath.length > 0;
  const canOpenDir = Boolean(!session.isRemote && hasPath);
  const workspaceHostBadge = session.isRemote
    ? session.hostName || "远程"
    : "本机";

  const sessionHost = useMemo(
    () => hosts.find((h) => h.id === session.hostId) ?? null,
    [hosts, session.hostId],
  );
  const onlineHosts = useMemo(
    () =>
      hosts.filter((h) => h.status !== "offline" && h.lifecycle !== "hidden"),
    [hosts],
  );
  const switchableWorkspaces = useMemo(() => {
    const items: Array<{ host: HostNode; project: string }> = [];
    for (const host of onlineHosts) {
      for (const project of host.projects) {
        items.push({ host, project });
      }
    }
    return items;
  }, [onlineHosts]);
  const folderPickHostId =
    sessionHost && sessionHost.status !== "offline"
      ? sessionHost.id
      : (onlineHosts[0]?.id ?? session.hostId);

  const diffStatText = session.diffStat?.trim() ?? "";
  const diffMatch = diffStatText
    ? /^(\+\d+)\s+(-\d+)$/.exec(diffStatText)
    : null;
  const remoteStatusClass =
    sessionHost?.status === "offline"
      ? "offline"
      : sessionHost?.status === "degraded"
        ? "degraded"
        : "";

  const startRename = () => {
    if (isDraft) return;
    setTitleDraft(session.title);
    setEditingTitle(true);
  };

  const commitRename = () => {
    setEditingTitle(false);
    const next = titleDraft.trim();
    if (next && next !== session.title) onRenameSession(session.id, next);
  };

  const triggerExport = () => {
    onExportMarkdown?.(session.id);
    if (exportTimerRef.current !== null)
      window.clearTimeout(exportTimerRef.current);
    setExported(true);
    exportTimerRef.current = window.setTimeout(() => {
      exportTimerRef.current = null;
      setExported(false);
    }, 1500);
    setMenuOpen(false);
  };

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

  return (
    <div className="thread-header thread-header-surface">
      <div className="thread-header-left">
        {isDraft ? (
          <>
            <span className="thread-title-btn thread-title-draft">新会话</span>
            <span
              className="thread-fork-pill thread-draft-pill mono"
              title="发送首条消息后创建持久会话"
            >
              <span>草稿</span>
            </span>
          </>
        ) : editingTitle ? (
          <input
            className="thread-title-input"
            value={titleDraft}
            autoFocus
            onChange={(e) => setTitleDraft(e.target.value)}
            onBlur={commitRename}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") {
                e.preventDefault();
                e.stopPropagation();
                commitRename();
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setEditingTitle(false);
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="thread-title-btn"
            onClick={startRename}
            title="点击重命名"
          >
            {session.title}
          </button>
        )}
        {!isDraft && session.parentSessionId && (
          <span
            className="thread-fork-pill mono"
            title={`Fork 自 ${session.parentSessionId}`}
          >
            <GitFork size={11} />
            <span>
              Fork
              {session.forkedAtSeq !== undefined
                ? ` #${session.forkedAtSeq}`
                : ""}
            </span>
          </span>
        )}

        <span className="thread-header-divider" aria-hidden="true" />

        <div className="pop-anchor thread-ws-anchor" ref={wsRef}>
          <button
            type="button"
            className={`thread-ws-pill ${wsOpen ? "open" : ""} ${isDraft ? "is-draft" : ""} ${wsPulsing ? "pulse" : ""}`}
            onClick={() => {
              setWsOpen((v) => !v);
              setMenuOpen(false);
            }}
            aria-expanded={wsOpen}
            aria-haspopup="dialog"
            aria-label="工作区详情"
            title={
              hasBranch ? `${session.project} · ${branchName}` : session.project
            }
            data-testid="thread-workspace-pill"
          >
            {hasBranch ? (
              <GitBranch size={11} className="thread-ws-icon" />
            ) : (
              <Folder size={11} className="thread-ws-icon" />
            )}
            <span className="thread-ws-project">
              {session.project || "工作区"}
            </span>
            {hasBranch && (
              <span className="thread-ws-branch-wrap">
                <span className="thread-ws-sep" aria-hidden="true">
                  ·
                </span>
                <span className="thread-ws-branch mono">{branchName}</span>
              </span>
            )}
            {isDraft && <ChevronDown size={11} className="thread-ws-chevron" />}
          </button>

          {wsOpen && (
            <div
              className="popover-menu drop-down thread-ws-popover"
              role="dialog"
              aria-label="工作区详情"
              data-testid="thread-workspace-popover"
            >
              <div className="thread-ws-pop-head">
                <span className="thread-ws-pop-title">工作区</span>
                <span
                  className="thread-ws-host-badge"
                  title={session.hostName || workspaceHostBadge}
                >
                  {workspaceHostBadge}
                </span>
              </div>
              <div className="thread-ws-meta-list">
                <div className="thread-ws-field">
                  <span className="thread-ws-label">项目</span>
                  <span className="thread-ws-value" title={session.project}>
                    {session.project}
                  </span>
                </div>
                <div className="thread-ws-field">
                  <span className="thread-ws-label">分支</span>
                  {hasBranch ? (
                    <span
                      className="thread-ws-branch-pill mono"
                      title={branchName}
                    >
                      <GitBranch size={10} className="thread-ws-branch-icon" />
                      <span className="thread-ws-branch-text">
                        {branchName}
                      </span>
                    </span>
                  ) : (
                    <span className="thread-ws-empty">非 Git 仓库</span>
                  )}
                </div>
              </div>
              <div className="popover-sep" />
              <div className="thread-ws-path-section">
                <div className="thread-ws-path-head">
                  <span className="thread-ws-label">路径</span>
                  <div className="thread-ws-actions">
                    {hasPath && (
                      <button
                        type="button"
                        className={`thread-ws-action-btn ${copiedPath ? "copied" : ""}`}
                        onClick={() => void handleCopyPath()}
                        aria-label={copiedPath ? "已复制路径" : "复制路径"}
                      >
                        {copiedPath ? <Check size={11} /> : <Copy size={11} />}
                        <span>{copiedPath ? "已复制" : "复制路径"}</span>
                      </button>
                    )}
                    {canOpenDir && (
                      <button
                        type="button"
                        className="thread-ws-action-btn"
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
                  className={`thread-ws-path-box mono ${hasPath ? "" : "empty"}`}
                  data-selectable={hasPath ? "true" : undefined}
                >
                  {hasPath ? cwdPath : "未设置工作路径"}
                </div>
              </div>

              {isDraft && (onSwitchWorkspace || onPickProjectFolder) && (
                <>
                  <div className="popover-sep" />
                  <div className="popover-label thread-ws-switch-label">
                    切换工作区
                  </div>
                  {switchableWorkspaces.length > 0 && (
                    <div className="thread-ws-switch-list">
                      {switchableWorkspaces.map(({ host, project }) => {
                        const isCurrent =
                          host.id === session.hostId &&
                          project === session.project;
                        return (
                          <button
                            key={`${host.id}:${project}`}
                            type="button"
                            className={`popover-item thread-ws-switch-item ${isCurrent ? "active" : ""}`}
                            onClick={() => {
                              setWsOpen(false);
                              if (!isCurrent) {
                                onSwitchWorkspace?.(host.id, project);
                              }
                            }}
                          >
                            <span className="thread-ws-switch-main">
                              <Folder
                                size={12}
                                className="thread-ws-switch-icon"
                              />
                              <span
                                className="thread-ws-switch-name"
                                title={project}
                              >
                                {project}
                              </span>
                              {(onlineHosts.length > 1 || !host.isLocal) && (
                                <span
                                  className="thread-ws-switch-host"
                                  title={host.name}
                                >
                                  {host.name}
                                </span>
                              )}
                            </span>
                            {isCurrent && (
                              <Check
                                size={12}
                                className="thread-ws-switch-check"
                              />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  )}
                  {onPickProjectFolder && folderPickHostId && (
                    <button
                      type="button"
                      className="popover-item thread-ws-add-folder"
                      onClick={() => {
                        setWsOpen(false);
                        onPickProjectFolder(folderPickHostId);
                      }}
                    >
                      <span className="menu-item-label">
                        <FolderPlus size={12} />
                        <span>添加项目文件夹…</span>
                      </span>
                    </button>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="thread-header-right">
        {session.isRemote && (
          <span
            className={`thread-remote-chip ${remoteStatusClass}`}
            title={
              sessionHost?.status === "offline"
                ? `${session.hostName} · 离线`
                : sessionHost?.status === "degraded"
                  ? `${session.hostName} · 连接异常`
                  : `远程节点 · ${session.hostName}`
            }
            data-testid="thread-remote-chip"
          >
            {sessionHost && sessionHost.status !== "online" && (
              <span
                className={`status-dot ${sessionHost.status === "offline" ? "dot-offline" : "dot-degraded"}`}
                aria-hidden="true"
              />
            )}
            <Server size={11} className="thread-remote-icon" />
            <span className="thread-remote-name">{session.hostName}</span>
          </span>
        )}

        {diffStatText && (
          <button
            type="button"
            className={`thread-diff-pill mono ${diffPanelOpen ? "active" : ""}`}
            onClick={() => onOpenDiff?.()}
            aria-label={`查看变更 ${diffStatText}`}
            aria-pressed={diffPanelOpen}
            title="打开 Diff 面板"
            data-testid="thread-diff-pill"
          >
            <FileDiff size={12} className="thread-diff-icon" />
            {diffMatch?.[1] && diffMatch[2] ? (
              <>
                <span className="diff-add">{diffMatch[1]}</span>
                <span className="diff-del">{diffMatch[2]}</span>
              </>
            ) : (
              <span>{diffStatText}</span>
            )}
          </button>
        )}

        {/* Reading density + Export Markdown + collapsed-sidebar Archive fallback */}
        <div className="pop-anchor" ref={menuRef}>
          <button
            type="button"
            className="icon-btn"
            onClick={() => {
              setMenuOpen((v) => !v);
              setWsOpen(false);
            }}
            aria-expanded={menuOpen}
            aria-label="当前会话视图与导出菜单"
            title={isDraft ? "显示密度" : "显示密度与导出"}
          >
            <MoreHorizontal size={15} />
          </button>
          {menuOpen && (
            <div className="popover-menu drop-down align-right">
              <div className="popover-label">显示密度</div>
              {(
                [
                  ["compact", "紧凑"],
                  ["standard", "标准"],
                  ["detailed", "完整"],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`popover-item ${density === key ? "active" : ""}`}
                  onClick={() => {
                    onChangeDensity(key);
                    setMenuOpen(false);
                  }}
                >
                  <span>{label}</span>
                  {density === key && <Check size={12} />}
                </button>
              ))}
              {!isDraft && (
                <>
                  <div className="popover-sep" />
                  <button
                    type="button"
                    className="popover-item"
                    onClick={triggerExport}
                  >
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 6,
                      }}
                    >
                      <Download size={13} />{" "}
                      {exported ? "已导出 Markdown" : "导出 Markdown"}
                    </span>
                  </button>
                  {!sidebarOpen && (
                    <>
                      <div className="popover-sep" />
                      <button
                        type="button"
                        className="popover-item"
                        onClick={() => {
                          onArchiveToggle(session.id);
                          setMenuOpen(false);
                        }}
                      >
                        <span
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 6,
                          }}
                        >
                          <Archive size={13} />{" "}
                          {session.archived ? "恢复会话" : "归档会话"}
                        </span>
                      </button>
                    </>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
