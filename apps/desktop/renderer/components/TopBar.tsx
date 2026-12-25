import { useEffect, useMemo, useRef, useState } from "react";
import {
  Bell,
  CheckCircle2,
  Columns2,
  PanelLeft,
  Search,
  Sparkles,
  Terminal,
} from "lucide-react";
import type {
  CanvasMode,
  DesktopSnapshot,
  PrimaryTab,
  SessionItem,
  WorkId,
} from "../bridge/types";
import { useKeyboard, useRegisterOverlay } from "../keyboard/context";
import {
  getCommandPrimaryBinding,
  TERMINAL_TOGGLE_COMMAND_ID,
} from "../keyboard/registry";
import {
  buildUnifiedAttentionItems,
  type UnifiedAttentionItem,
} from "./attention-summary";

interface TopBarProps {
  snapshot: DesktopSnapshot;
  activeSession: SessionItem | null;
  activeNodeId?: string;
  canvasMode?: CanvasMode;
  primaryTab?: PrimaryTab | "archive";
  activeWorkTitle?: string | null;
  sidebarOpen: boolean;
  inspectorFull?: boolean;
  diffPanelOpen: boolean;
  terminalOpen: boolean;
  chiefDrawerOpen?: boolean;
  codeWorkspaceEnabled?: boolean;
  onToggleSidebar: () => void;
  onToggleDiffPanel: () => void;
  onToggleTerminal: () => void;
  onToggleChiefDrawer?: () => void;
  onOpenCommandPalette: () => void;
  onSelectAttentionSession: (sessionId: string) => void;
  onSelectAttentionWork?: (workId: WorkId) => void;
}

export function TopBar({
  snapshot,
  activeSession,
  activeNodeId = "",
  canvasMode,
  primaryTab = "sessions",
  activeWorkTitle = null,
  sidebarOpen,
  inspectorFull = false,
  diffPanelOpen,
  terminalOpen,
  chiefDrawerOpen = false,
  codeWorkspaceEnabled = true,
  onToggleSidebar,
  onToggleDiffPanel,
  onToggleTerminal,
  onToggleChiefDrawer,
  onOpenCommandPalette,
  onSelectAttentionSession,
  onSelectAttentionWork,
}: TopBarProps) {
  const { commands, isMac } = useKeyboard();
  const [attentionOpen, setAttentionOpen] = useState(false);
  useRegisterOverlay(attentionOpen);
  const attentionRef = useRef<HTMLDivElement>(null);

  const effectiveMode: CanvasMode =
    canvasMode ??
    (primaryTab === "work"
      ? activeWorkTitle
        ? "work_item"
        : "work_ledger"
      : primaryTab === "archive"
        ? "archive"
        : "session");

  const {
    items: pendingItems,
    running,
    totalCount: pendingCount,
    runningCount,
    blockingCount,
    chiefAttentionCount,
    hasActivity,
  } = useMemo(() => buildUnifiedAttentionItems(snapshot), [snapshot]);

  const activeChiefState = useMemo(() => {
    if (activeNodeId && snapshot.chiefByNode?.[activeNodeId]) {
      return snapshot.chiefByNode[activeNodeId];
    }
    const online = snapshot.hosts.find((h) => h.status === "online");
    return online ? snapshot.chiefByNode?.[online.id] : undefined;
  }, [activeNodeId, snapshot.chiefByNode, snapshot.hosts]);

  const chiefOrbTone =
    blockingCount > 0 || chiefAttentionCount > 0
      ? "attention"
      : activeChiefState?.status === "running" ||
          activeChiefState?.status === "rolling_over"
        ? "running"
        : "idle";

  useEffect(() => {
    if (!attentionOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      if (
        attentionRef.current &&
        !attentionRef.current.contains(e.target as Node)
      ) {
        setAttentionOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setAttentionOpen(false);
      }
    };
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [attentionOpen]);

  const sidebarKey =
    getCommandPrimaryBinding(commands, "view.toggle-sidebar", isMac, "mod+b") ??
    "";
  const cmdkKey =
    getCommandPrimaryBinding(commands, "app.command-palette", isMac, "mod+k") ??
    "";
  const diffKey =
    getCommandPrimaryBinding(
      commands,
      "nav.toggle-inspector",
      isMac,
      "mod+3",
    ) ?? "";
  const termKey =
    getCommandPrimaryBinding(
      commands,
      TERMINAL_TOGGLE_COMMAND_ID,
      isMac,
      "mod+4",
    ) ?? "";
  const attentionKey =
    getCommandPrimaryBinding(commands, "approval.next", isMac, "mod+shift+a") ??
    "";
  const attentionChordKey =
    getCommandPrimaryBinding(commands, "chord.approval", isMac, "g a") ?? "";
  const chiefDrawerKey =
    getCommandPrimaryBinding(commands, "chief.toggle-drawer", isMac, "mod+j") ??
    "";

  const handleSelectAttention = (item: UnifiedAttentionItem) => {
    setAttentionOpen(false);
    if (item.source === "work" && item.workId && onSelectAttentionWork) {
      onSelectAttentionWork(item.workId);
      return;
    }
    if (item.sessionId) {
      onSelectAttentionSession(item.sessionId);
    } else if (item.workId && onSelectAttentionWork) {
      onSelectAttentionWork(item.workId);
    }
  };

  const headerCounts =
    pendingCount > 0 && runningCount > 0
      ? `待处理 ${pendingCount} · 运行中 ${runningCount}`
      : pendingCount > 0
        ? `待处理 ${pendingCount}`
        : `运行中 ${runningCount}`;

  const isSessionMode = effectiveMode === "session";
  const isWorkMode =
    effectiveMode === "work_ledger" || effectiveMode === "work_item";
  const showCompactBreadcrumb =
    effectiveMode !== "chief" &&
    (isWorkMode || effectiveMode === "archive" || !sidebarOpen || inspectorFull);

  const badgeLabel = (item: UnifiedAttentionItem): string => {
    if (item.kind === "work_conflict") return "方案分歧";
    if (item.kind === "work_review") return "待确认";
    if (item.kind === "question") return "待回复";
    if (item.kind === "elicitation") return "待补充";
    return "待审批";
  };

  return (
    <header className="topbar" data-testid="topbar">
      <div className="topbar-left">
        <button
          type="button"
          className={`icon-btn ${sidebarOpen ? "active" : ""}`}
          onClick={onToggleSidebar}
          aria-label="切换左侧栏"
          title={`切换左侧栏 (${sidebarKey})`}
        >
          <PanelLeft size={15} />
        </button>

        {showCompactBreadcrumb && (
          <nav className="breadcrumb" aria-label="当前位置">
            {isWorkMode ? (
              activeWorkTitle ? (
                <>
                  <span className="breadcrumb-project">事项账本</span>
                  <span className="breadcrumb-sep" aria-hidden="true">
                    /
                  </span>
                  <span className="breadcrumb-current" title={activeWorkTitle}>
                    {activeWorkTitle}
                  </span>
                </>
              ) : (
                <span className="breadcrumb-current">事项账本</span>
              )
            ) : effectiveMode === "archive" ? (
              <span className="breadcrumb-current">已归档</span>
            ) : activeSession ? (
              <>
                {activeSession.project && (
                  <>
                    <span
                      className="breadcrumb-project"
                      title={activeSession.project}
                    >
                      {activeSession.project}
                    </span>
                    <span className="breadcrumb-sep" aria-hidden="true">
                      /
                    </span>
                  </>
                )}
                <span
                  className="breadcrumb-current"
                  title={activeSession.isDraft ? "新会话" : activeSession.title}
                >
                  {activeSession.isDraft ? "新会话" : activeSession.title}
                </span>
              </>
            ) : (
              <span className="breadcrumb-current">Metis</span>
            )}
          </nav>
        )}
      </div>

      <div className="topbar-center">
        <button
          type="button"
          className="cmdk-trigger"
          onClick={onOpenCommandPalette}
          aria-label="全局命令与搜索"
          title={`搜索或命令 (${cmdkKey})`}
        >
          <span
            style={{ display: "inline-flex", alignItems: "center", gap: 6 }}
          >
            <Search size={13} />
            <span>搜索或命令…</span>
          </span>
          <span className="kbd mono">{cmdkKey}</span>
        </button>
      </div>

      <div className="topbar-right">
        <div className="pop-anchor" ref={attentionRef}>
          {hasActivity ? (
            <button
              type="button"
              className={`attention-pill ${pendingCount > 0 ? "has-approval" : "has-working"} ${attentionOpen ? "open" : ""}`}
              onClick={() => setAttentionOpen((v) => !v)}
              aria-expanded={attentionOpen}
              aria-haspopup="dialog"
              aria-label={
                pendingCount > 0
                  ? `待处理 ${pendingCount}${runningCount > 0 ? `，运行中 ${runningCount}` : ""}`
                  : `运行中 ${runningCount}`
              }
              title={`活动中心 (${attentionKey})`}
              data-testid="attention-trigger"
            >
              {pendingCount > 0 ? (
                <>
                  <Bell size={13} />
                  <span className="tnum">待处理 {pendingCount}</span>
                  {runningCount > 0 && (
                    <span className="tnum attention-pill-sub">
                      · {runningCount}
                    </span>
                  )}
                </>
              ) : (
                <>
                  <span className="status-dot dot-working pulse-dot" />
                  <span className="tnum">{runningCount}</span>
                </>
              )}
            </button>
          ) : (
            <button
              type="button"
              className={`icon-btn attention-bell-idle ${attentionOpen ? "open" : ""}`}
              onClick={() => setAttentionOpen((v) => !v)}
              aria-expanded={attentionOpen}
              aria-haspopup="dialog"
              aria-label="无待处理项"
              title={`活动中心 · 无待处理项 (${attentionKey})`}
              data-testid="attention-trigger"
            >
              <Bell size={14} />
            </button>
          )}

          {attentionOpen && (
            <div
              className="popover-menu drop-down align-right attention-popover"
              role="dialog"
              aria-label="活动中心"
              data-testid="attention-popover"
            >
              {hasActivity ? (
                <>
                  <div className="attention-pop-header">
                    <span className="attention-pop-title">活动中心</span>
                    <span className="attention-pop-counts tnum">
                      {headerCounts}
                    </span>
                  </div>
                  <div className="attention-pop-body">
                    {pendingItems.length > 0 && (
                      <>
                        <div className="popover-label attention-section-label">
                          <span>待处理</span>
                          <span className="tnum">{pendingCount}</span>
                        </div>
                        {pendingItems.map((item) => (
                          <button
                            key={item.id}
                            type="button"
                            className="popover-item attention-row"
                            onClick={() => handleSelectAttention(item)}
                          >
                            <span
                              className={`status-dot ${
                                item.blocking ? "dot-approval" : "dot-unread"
                              }`}
                            />
                            <span className="attention-row-main">
                              <span className="attention-row-top">
                                <span className="attention-row-title">
                                  {item.title}
                                </span>
                                {item.isActive && (
                                  <span className="attention-active-tag">
                                    当前
                                  </span>
                                )}
                                <span
                                  className={`attention-kind-badge ${
                                    item.riskLevel === "destructive"
                                      ? "destructive"
                                      : item.kind === "question"
                                        ? "question"
                                        : "approval"
                                  }`}
                                >
                                  {badgeLabel(item)}
                                </span>
                              </span>
                              <span className="attention-row-meta">
                                {item.project
                                  ? `${item.hostName} / ${item.project}`
                                  : item.hostName}
                              </span>
                              <span className="attention-row-summary">
                                {item.summary}
                              </span>
                            </span>
                          </button>
                        ))}
                      </>
                    )}

                    {pendingItems.length > 0 && running.length > 0 && (
                      <div className="popover-sep" />
                    )}

                    {running.length > 0 && (
                      <>
                        <div className="popover-label attention-section-label">
                          <span>运行中</span>
                          <span className="tnum">{runningCount}</span>
                        </div>
                        {running.map((item) => (
                          <button
                            key={item.sessionId}
                            type="button"
                            className="popover-item attention-row"
                            onClick={() => {
                              setAttentionOpen(false);
                              onSelectAttentionSession(item.sessionId);
                            }}
                          >
                            <span className="status-dot dot-working pulse-dot" />
                            <span className="attention-row-main">
                              <span className="attention-row-top">
                                <span className="attention-row-title">
                                  {item.title}
                                </span>
                                {item.isActive && (
                                  <span className="attention-active-tag">
                                    当前
                                  </span>
                                )}
                                {item.elapsed && (
                                  <span className="attention-row-elapsed tnum">
                                    {item.elapsed}
                                  </span>
                                )}
                              </span>
                              <span className="attention-row-meta">
                                {item.project
                                  ? `${item.hostName} / ${item.project}`
                                  : item.hostName}
                              </span>
                            </span>
                          </button>
                        ))}
                      </>
                    )}
                  </div>
                </>
              ) : (
                <div className="attention-empty">
                  <CheckCircle2 size={18} className="attention-empty-icon" />
                  <span className="attention-empty-text">
                    暂无待办或运行中会话
                  </span>
                  <span className="attention-empty-hint">
                    <span className="kbd mono">{attentionKey}</span>
                    <span>/</span>
                    <span className="kbd mono">{attentionChordKey}</span>
                    <span>快速跳转待处理</span>
                  </span>
                </div>
              )}
            </div>
          )}
        </div>

        {isSessionMode && (
          <div className="layout-toggles" role="group" aria-label="面板开关">
            <button
              type="button"
              className={`icon-btn ${diffPanelOpen ? "active" : ""}`}
              onClick={onToggleDiffPanel}
              aria-label={
                codeWorkspaceEnabled ? "切换 Diff / 文件面板" : "切换产物面板"
              }
              title={
                codeWorkspaceEnabled
                  ? diffKey
                    ? `Diff / 文件面板 (${diffKey})`
                    : "Diff / 文件面板"
                  : diffKey
                    ? `产物面板 (${diffKey})`
                    : "产物面板"
              }
            >
              <Columns2 size={14} />
            </button>
            {codeWorkspaceEnabled && (
              <button
                type="button"
                className={`icon-btn ${terminalOpen ? "active" : ""}`}
                onClick={onToggleTerminal}
                aria-label="切换底部终端"
                title={`终端 (${termKey})`}
              >
                <Terminal size={14} />
              </button>
            )}
          </div>
        )}

        {onToggleChiefDrawer && (
          <button
            type="button"
            className={`metis-summon-orb tone-${chiefOrbTone} ${
              chiefDrawerOpen || effectiveMode === "chief" ? "active" : ""
            }`}
            aria-pressed={chiefDrawerOpen || effectiveMode === "chief"}
            aria-label={
              effectiveMode === "chief"
                ? "Metis 主舞台"
                : chiefDrawerOpen
                  ? "收起 Metis 抽屉"
                  : "唤起 Metis 抽屉"
            }
            title={chiefDrawerKey ? `Metis (${chiefDrawerKey})` : "Metis"}
            onClick={onToggleChiefDrawer}
            data-testid="topbar-metis-orb"
            data-orb-tone={chiefOrbTone}
          >
            <span className={`metis-orb-dot tone-${chiefOrbTone}`} aria-hidden="true" />
            <Sparkles size={12} className="metis-orb-icon" aria-hidden="true" />
            <span className="metis-orb-label">Metis</span>
          </button>
        )}
      </div>
    </header>
  );
}
