import { useEffect, useRef, type MutableRefObject } from "react";
import { getExtraSessionConfigOptions } from "@metis/client-core/config-options";
import { pathBaseName, workspaceGitKey } from "./bridge/path-utils";
import {
  resolveResidentQuotaEntries,
  resolveSessionQuotaSourceKey,
} from "./bridge/quota-store";
import type {
  CanvasMode,
  DesktopSnapshot,
  ModelCatalogEntry,
  PrimaryTab,
  RendererBridge,
  SessionItem,
} from "./bridge/types";
import {
  findPreviousRewindTarget,
  isSessionBusyStatus,
  resolveForkParentSessionId,
  resolveSessionCapabilities,
  SESSION_REWIND_OPEN_EVENT,
} from "./components/fork-rewind-utils";
import type { InspectorTab } from "./components/InspectorPane";
import type { SettingsTab } from "./components/SettingsModal";
import { useKeyboard, type KeyboardContextValue } from "./keyboard/context";
import {
  NAV_BACK_STACK_BINDINGS,
  OVERVIEW_COMMAND_BINDINGS,
  PARENT_SESSION_COMMAND_BINDINGS,
  QUICK_SUMMON_BINDINGS,
  QUICK_SUMMON_COMMAND_ID,
  SIDECAR_TOGGLE_BINDINGS,
  SIDECAR_TOGGLE_COMMAND_ID,
  SUBAGENT_NEXT_SIBLING_BINDINGS,
  SUBAGENT_NEXT_SIBLING_COMMAND_ID,
  SUBAGENT_PREV_SIBLING_BINDINGS,
  SUBAGENT_PREV_SIBLING_COMMAND_ID,
  TERMINAL_TOGGLE_BINDINGS,
  TERMINAL_TOGGLE_COMMAND_ID,
  VIEWPORT_CONTEXT_TOGGLE_BINDINGS,
  VIEWPORT_CONTEXT_TOGGLE_COMMAND_ID,
} from "./keyboard/registry";
import type { CommandDefinition, FocusRegionId } from "./keyboard/types";

const OFF_EFFORT_SET = new Set(["off", "false", "none", "disabled"]);

function hasResidentOrSessionQuota(
  snapshot: DesktopSnapshot,
  activeSession: SessionItem | null,
): boolean {
  const effectiveHostId =
    activeSession?.hostId ??
    snapshot.hosts.find((h) => h.isLocal && h.status === "online")?.id ??
    snapshot.hosts.find((h) => h.status === "online")?.id ??
    snapshot.hosts[0]?.id ??
    null;
  const resident = resolveResidentQuotaEntries({
    quotaByNodeSource: snapshot.quotaByNodeSource,
    activeHostId: effectiveHostId,
    hosts: snapshot.hosts,
    sessions: snapshot.sessions,
  });
  if (resident.length > 0) return true;
  return Boolean(
    resolveSessionQuotaSourceKey(activeSession, snapshot.quotaByNodeSource),
  );
}

export interface DesktopCommandBindings {
  bridge: RendererBridge;
  snapshot: DesktopSnapshot;
  activeSession: SessionItem | null;
  activeNodeId: string;
  activeWorkspaceId: string;
  primaryTab: PrimaryTab;
  canvasMode?: CanvasMode;
  sidebarOpen: boolean;
  diffPanelOpen: boolean;
  inspectorTab?: InspectorTab;
  hasInspectorCwd?: boolean;
  codeWorkspaceEnabled?: boolean;
  terminalOpen: boolean;
  hasTerminalSession?: boolean;
  sidecarOpen?: boolean;
  sharedBottomDock?: boolean;
  bottomDockActiveTab?: "terminal" | "sidecar";
  onActivateBottomDockTab?: (tab: "terminal" | "sidecar") => void;
  composerTextareaRef: MutableRefObject<HTMLElement | null>;
  setPrimaryTab: (tab: PrimaryTab) => void;
  onOpenWorkLedger?: () => void;
  onQuickCapture?: () => void;
  onToggleQuickSummon?: () => void;
  onToggleSidecar?: () => void;
  onToggleViewportContext?: () => void;
  onNavBack?: () => void;
  canNavBack?: boolean;
  setSidebarOpen: (next: boolean | ((v: boolean) => boolean)) => void;
  setDiffPanelOpen: (next: boolean | ((v: boolean) => boolean)) => void;
  setInspectorTab?: (tab: InspectorTab) => void;
  setInspectorFullWidth: (next: boolean) => void;
  setTerminalOpen: (next: boolean | ((v: boolean) => boolean)) => void;
  toggleCommandPalette: () => void;
  openSettings: (tab?: SettingsTab, provider?: string) => void;
  toggleSettings: () => void;
  toggleShortcutSheet: () => void;
  focusNextAttention: () => void;
  openExternalFile?: () => void;
  onSelectSession?: (sessionId: string) => void;
  onToggleTheme?: () => void;
}

export function findSiblingSubagentSessionId(
  sessions: readonly SessionItem[],
  activeSession: SessionItem | null,
  delta: -1 | 1,
): string | null {
  if (
    !activeSession ||
    activeSession.origin !== "subagent" ||
    !activeSession.parentSessionId
  ) {
    return null;
  }
  const peers = sessions.filter(
    (s) =>
      !s.archived &&
      !s.isDraft &&
      s.origin === "subagent" &&
      s.parentSessionId === activeSession.parentSessionId,
  );
  if (peers.length <= 1) return null;
  const idx = peers.findIndex((s) => s.id === activeSession.id);
  if (idx < 0) return peers[0]?.id ?? null;
  const next = peers[(idx + delta + peers.length) % peers.length];
  return next && next.id !== activeSession.id ? next.id : null;
}

export function pickNextAttentionSessionId(
  snapshot: DesktopSnapshot,
): string | null {
  const ids: string[] = [];
  const archivedIds = new Set(
    snapshot.sessions.filter((s) => s.archived).map((s) => s.id),
  );
  const push = (id?: string | null) => {
    if (id && !archivedIds.has(id) && !ids.includes(id)) ids.push(id);
  };
  for (const approval of Object.values(snapshot.pendingApprovalsBySession)) {
    push(approval.sessionId);
  }
  for (const question of Object.values(snapshot.pendingQuestionsBySession)) {
    push(question.sessionId);
  }
  for (const s of snapshot.sessions) {
    if (!s.archived && (s.status === "approval" || s.status === "question"))
      push(s.id);
  }
  if (ids.length === 0)
    return (
      snapshot.sessions.find((s) => !s.archived && s.status === "running")
        ?.id ?? null
    );
  const curIdx = snapshot.activeSessionId
    ? ids.indexOf(snapshot.activeSessionId)
    : -1;
  return ids[(curIdx + 1) % ids.length] ?? ids[0] ?? null;
}

export function cycleActiveEffort(
  snapshot: DesktopSnapshot,
  session: SessionItem | null,
  bridge: RendererBridge,
): void {
  if (!session || session.archived) return;
  const models = snapshot.modelCatalogByNode[session.hostId] ?? [];
  const entry: ModelCatalogEntry | undefined = session.model
    ? (models.find(
        (m) =>
          m.id === session.model &&
          (!session.provider || m.provider === session.provider),
      ) ??
      (!session.provider
        ? models.find((m) => m.id === session.model)
        : undefined))
    : (models.find((m) => m.configured) ?? models[0]);
  if (!entry || entry.reasoning.kind === "none") return;
  const raw = session.effort;
  if (entry.reasoning.kind === "toggle") {
    const isOn = !raw
      ? entry.reasoning.defaultEnabled
      : !OFF_EFFORT_SET.has(raw.toLowerCase());
    void bridge.selectModel(
      session.hostId,
      entry.provider,
      entry.id,
      isOn ? "off" : "on",
      session.id,
    );
    return;
  }
  const { levels, defaultLevel } = entry.reasoning;
  if (levels.length === 0) return;
  const curId = raw && levels.some((l) => l.id === raw) ? raw : defaultLevel;
  const idx =
    curId !== undefined ? levels.findIndex((l) => l.id === curId) : -1;
  const next = idx >= 0 ? levels[(idx + 1) % levels.length] : levels[0];
  if (next)
    void bridge.selectModel(
      session.hostId,
      entry.provider,
      entry.id,
      next.id,
      session.id,
    );
}

export function useSyncFocusRegions(
  activeRegion: FocusRegionId,
  deps: readonly unknown[],
  composerTextareaRef: MutableRefObject<HTMLElement | null>,
): void {
  useEffect(() => {
    const syncEl = (
      selector: string,
      region: FocusRegionId,
      manageActive: boolean,
    ) => {
      const el = document.querySelector<HTMLElement>(selector);
      if (!el) return;
      if (!el.dataset.focusRegion) el.dataset.focusRegion = region;
      if (!el.hasAttribute("tabindex") && region !== "sidebar")
        el.tabIndex = -1;
      if (manageActive) {
        if (activeRegion === region) el.dataset.regionActive = "true";
        else delete el.dataset.regionActive;
      }
    };
    syncEl('[data-testid="sidebar"]', "sidebar", true);
    syncEl('[data-testid="main-pane"]', "stream", false);
    syncEl(
      '[data-focus-region="bottom-dock"], [data-testid="approval-dock"], [data-testid="question-dock"]',
      "bottom-dock",
      true,
    );
    const rightDockEl = document.querySelector<HTMLElement>(
      '[data-testid="workbench-right-dock"]',
    );
    if (rightDockEl) {
      syncEl('[data-testid="workbench-right-dock"]', "inspector", true);
      const embeddedInspector = document.querySelector<HTMLElement>(
        '[data-testid="inspector-pane"][data-embedded="true"]',
      );
      if (embeddedInspector) {
        delete embeddedInspector.dataset.regionActive;
        delete embeddedInspector.dataset.focusRegion;
      }
    } else {
      syncEl(
        '[data-testid="inspector-pane"]:not([data-embedded="true"])',
        "inspector",
        true,
      );
    }
    syncEl('[data-testid="terminal-dock"]', "terminal", true);
    syncEl('[data-testid="quick-summon-bar"]', "quick-summon", true);
    syncEl('[data-testid="sidecar-ask-pane"]', "sidecar-ask", true);
    if (composerTextareaRef.current)
      composerTextareaRef.current.dataset.focusRegion = "composer";
  }, [activeRegion, composerTextareaRef, ...deps]);
}

export interface DesktopCommandRef {
  current: DesktopCommandBindings & { kb: KeyboardContextValue };
}

export interface DesktopCommandFlags {
  readonly hasActiveSession: boolean;
  readonly hasActiveGitSession: boolean;
  readonly isActiveWorktreeSession: boolean;
  readonly canForkActiveSession?: boolean;
  readonly canRewindActiveSession?: boolean;
  readonly hasForkParentSession?: boolean;
  readonly hasActiveQuota?: boolean;
  readonly hasActivePlan?: boolean;
  readonly hasActiveExtraOptions?: boolean;
  readonly hasActiveArtifacts?: boolean;
  readonly hasThemeToggle: boolean;
}

export function createDesktopCommands(
  ref: DesktopCommandRef,
  flags: DesktopCommandFlags,
): CommandDefinition[] {
  const {
    hasActiveSession,
    hasActiveGitSession,
    isActiveWorktreeSession,
    canForkActiveSession = false,
    canRewindActiveSession = false,
    hasForkParentSession = false,
    hasActiveQuota = false,
    hasActivePlan = false,
    hasActiveExtraOptions = false,
    hasActiveArtifacts = false,
    hasThemeToggle,
  } = flags;
  const isInspectorDisabledOffSession = (s: DesktopCommandBindings): boolean =>
    Boolean(
      s.canvasMode &&
        s.canvasMode !== "session" &&
        s.codeWorkspaceEnabled === false,
    );
  const toggleInspector = (focusOnlyWhenOpen: boolean) => {
    const s = ref.current;
    if (isInspectorDisabledOffSession(s)) return;
    if (s.canvasMode && s.canvasMode !== "session") {
      if (s.hasInspectorCwd) {
        if (!s.diffPanelOpen) {
          s.setDiffPanelOpen(true);
          requestAnimationFrame(() => s.kb.focusRegion("inspector"));
        } else if (focusOnlyWhenOpen && s.kb.activeRegion !== "inspector") {
          s.kb.focusRegion("inspector");
        } else {
          s.setDiffPanelOpen(false);
          s.setInspectorFullWidth(false);
          s.kb.focusRegion("stream");
        }
        return;
      }
      if (!s.activeSession) return;
      s.setPrimaryTab("sessions");
      if (!s.diffPanelOpen) s.setDiffPanelOpen(true);
      requestAnimationFrame(() => s.kb.focusRegion("inspector"));
      return;
    }
    if (!s.diffPanelOpen) {
      s.setDiffPanelOpen(true);
      requestAnimationFrame(() => s.kb.focusRegion("inspector"));
    } else if (focusOnlyWhenOpen && s.kb.activeRegion !== "inspector") {
      s.kb.focusRegion("inspector");
    } else {
      s.setDiffPanelOpen(false);
      s.setInspectorFullWidth(false);
      s.kb.focusRegion("stream");
    }
  };
  const toggleTerminal = (focusOnlyWhenOpen: boolean) => {
    const s = ref.current;
    const activateTerminalTab = () => {
      s.onActivateBottomDockTab?.("terminal");
      requestAnimationFrame(() => s.kb.focusRegion("terminal"));
    };
    if (
      s.terminalOpen &&
      s.sharedBottomDock &&
      s.bottomDockActiveTab !== "terminal"
    ) {
      if (s.canvasMode && s.canvasMode !== "session" && !s.hasTerminalSession) {
        if (!s.activeSession) return;
        s.setPrimaryTab("sessions");
      }
      activateTerminalTab();
      return;
    }
    if (s.canvasMode && s.canvasMode !== "session") {
      if (s.hasTerminalSession) {
        if (!s.terminalOpen) {
          s.setTerminalOpen(true);
          activateTerminalTab();
        } else if (focusOnlyWhenOpen && s.kb.activeRegion !== "terminal") {
          s.kb.focusRegion("terminal");
        } else {
          s.setTerminalOpen(false);
          s.kb.focusRegion("stream");
        }
        return;
      }
      if (!s.activeSession) return;
      s.setPrimaryTab("sessions");
      if (!s.terminalOpen) s.setTerminalOpen(true);
      activateTerminalTab();
      return;
    }
    if (!s.terminalOpen) {
      s.setTerminalOpen(true);
      activateTerminalTab();
    } else if (focusOnlyWhenOpen && s.kb.activeRegion !== "terminal") {
      s.kb.focusRegion("terminal");
    } else {
      s.setTerminalOpen(false);
      s.kb.focusRegion("stream");
    }
  };
  const focusComposer = () => {
    const s = ref.current;
    s.setPrimaryTab("sessions");
    s.kb.focusRegion("composer");
    if (s.composerTextareaRef.current) s.composerTextareaRef.current.focus();
    else requestAnimationFrame(() => s.composerTextareaRef.current?.focus());
  };
  const stepZoom = (delta: number) => {
    const s = ref.current;
    const next = Math.min(
      2,
      Math.max(0.75, Math.round((s.snapshot.zoomFactor + delta) * 100) / 100),
    );
    void s.bridge.setZoomFactor(next);
  };
  const exportActiveMarkdown = () => {
    const s = ref.current;
    if (!s.activeSession) return;
    const md = s.bridge.exportMarkdown(s.activeSession.id);
    if (!md) return;
    const url = URL.createObjectURL(
      new Blob([md], { type: "text/markdown;charset=utf-8" }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = `${s.activeSession.id}.md`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return [
      {
        id: "app.command-palette",
        title: "打开命令面板",
        category: "导航",
        defaultBindings: ["mod+k", "mod+shift+p"],
        inputSafe: true,
        paletteHidden: true,
        run: () => ref.current.toggleCommandPalette(),
      },
      {
        id: "view.shortcuts-toggle",
        title: "切换快捷键",
        category: "视图",
        defaultBindings: ["mod+/"],
        inputSafe: true,
        paletteHidden: true,
        run: () => ref.current.toggleShortcutSheet(),
      },
      {
        id: "app.settings",
        title: "打开设置",
        category: "视图",
        description: "模型、外观、节点与身份",
        keywords: [
          "settings",
          "preferences",
          "config",
          "models",
          "设置",
          "模型",
          "节点",
        ],
        defaultBindings: ["mod+,"],
        inputSafe: true,
        run: () => ref.current.toggleSettings(),
      },
      {
        id: "nav.focus-sidebar",
        title: "聚焦侧边栏",
        category: "导航",
        keywords: ["sidebar", "focus", "sessions", "侧边栏", "聚焦"],
        defaultBindings: ["mod+1"],
        inputSafe: true,
        regions: ["sidebar"],
        run: () => {
          const s = ref.current;
          if (!s.kb.sidebarCursorId && s.snapshot.activeSessionId)
            s.kb.setSidebarCursorId(s.snapshot.activeSessionId);
          if (!s.sidebarOpen) {
            s.setSidebarOpen(true);
            requestAnimationFrame(() => s.kb.focusRegion("sidebar"));
            return;
          }
          s.kb.toggleFocus("sidebar", "stream");
        },
      },
      {
        id: "nav.focus-stream",
        title: "聚焦对话流 / 输入框",
        category: "导航",
        keywords: ["stream", "conversation", "composer", "对话流", "输入框"],
        defaultBindings: ["mod+2"],
        inputSafe: true,
        regions: ["stream", "composer"],
        run: () => {
          const s = ref.current;
          s.setPrimaryTab("sessions");
          if (s.kb.activeRegion === "stream" && s.composerTextareaRef.current)
            focusComposer();
          else s.kb.focusRegion("stream");
        },
      },
      {
        id: "nav.toggle-inspector",
        title: "切换 / 聚焦 Diff 审阅面板",
        category: "审阅",
        description: "工作区改动与文件树",
        keywords: [
          "diff",
          "files",
          "inspector",
          "review",
          "审查",
          "审阅",
          "面板",
          "文件",
        ],
        defaultBindings: ["mod+3"],
        inputSafe: true,
        regions: ["inspector"],
        when: () => !isInspectorDisabledOffSession(ref.current),
        run: () => toggleInspector(true),
      },
      {
        id: TERMINAL_TOGGLE_COMMAND_ID,
        title: "切换 / 聚焦终端",
        category: "视图",
        description: "集成终端",
        keywords: ["terminal", "shell", "console", "pty", "终端"],
        defaultBindings: TERMINAL_TOGGLE_BINDINGS,
        inputSafe: true,
        terminalSafe: true,
        regions: ["terminal"],
        run: () => toggleTerminal(true),
      },
      {
        id: "view.toggle-sidebar",
        title: "折叠 / 展开侧边栏",
        category: "视图",
        keywords: ["sidebar", "collapse", "toggle", "侧边栏", "折叠", "展开"],
        defaultBindings: ["mod+b"],
        inputSafe: true,
        run: () => ref.current.setSidebarOpen((v) => !v),
      },
      {
        id: "session.new",
        title: "新建会话",
        category: "会话",
        keywords: ["new", "session", "create", "新建", "会话"],
        defaultBindings: ["mod+n"],
        inputSafe: true,
        run: () => {
          const s = ref.current;
          if (!s.activeNodeId) return;
          s.setPrimaryTab("sessions");
          void s.bridge.createSession(s.activeNodeId, s.activeWorkspaceId);
        },
      },
      ...(hasActiveSession
        ? [
            {
              id: "session.goal-handoff",
              title: "目标级交接至新会话",
              category: "会话" as const,
              description: "提取当前目标与进展要点，在新会话中干净接续执行",
              keywords: [
                "handoff",
                "goal",
                "continue",
                "fresh",
                "session",
                "目标级交接",
                "交接",
                "新会话",
              ],
              defaultBindings: [] as readonly string[],
              when: () => {
                const s = ref.current;
                const cur = s.activeSession;
                if (
                  s.canvasMode !== "session" ||
                  !cur ||
                  cur.isDraft ||
                  cur.archived ||
                  cur.origin === "subagent"
                ) {
                  return false;
                }
                const host = s.snapshot.hosts.find((h) => h.id === cur.hostId);
                if (
                  host &&
                  host.status !== "online" &&
                  host.status !== "degraded"
                ) {
                  return false;
                }
                return true;
              },
              run: () => {
                window.dispatchEvent(new CustomEvent("metis:goal-handoff"));
              },
            },
            {
              id: "session.export-markdown",
              title: "导出当前会话为 Markdown",
              category: "会话" as const,
              description: "保存当前对话记录为 .md 文件",
              keywords: [
                "export",
                "markdown",
                "md",
                "download",
                "导出",
                "会话",
              ],
              defaultBindings: [] as readonly string[],
              run: exportActiveMarkdown,
            },
          ]
        : []),
      ...(canForkActiveSession
        ? [
            {
              id: "session.fork",
              title: "Fork 当前会话",
              category: "会话" as const,
              description: "从当前状态无损分叉为独立新会话",
              keywords: ["fork", "branch", "clone", "分叉", "分支", "会话"],
              defaultBindings: [] as readonly string[],
              when: () => {
                const s = ref.current;
                const cur = s.activeSession;
                if (
                  !cur ||
                  cur.isDraft ||
                  cur.archived ||
                  cur.origin === "subagent" ||
                  isSessionBusyStatus(cur.status)
                ) {
                  return false;
                }
                const host = s.snapshot.hosts.find((h) => h.id === cur.hostId);
                if (host?.status === "offline") return false;
                return resolveSessionCapabilities(cur, s.snapshot).canFork;
              },
              run: () => {
                const s = ref.current;
                const cur = s.activeSession;
                if (!cur) return;
                void s.bridge.forkSession(cur.id);
              },
            },
          ]
        : []),
      ...(canRewindActiveSession
        ? [
            {
              id: "session.rewind-last-turn",
              title: "回退上一轮…",
              category: "会话" as const,
              description: "打开确认弹窗，将当前会话回退至上一轮检查点",
              keywords: [
                "rewind",
                "rollback",
                "undo",
                "turn",
                "回退",
                "撤销",
                "上一轮",
              ],
              defaultBindings: [] as readonly string[],
              when: () => {
                const s = ref.current;
                const cur = s.activeSession;
                if (
                  !cur ||
                  cur.isDraft ||
                  cur.archived ||
                  cur.origin === "subagent" ||
                  isSessionBusyStatus(cur.status)
                ) {
                  return false;
                }
                const host = s.snapshot.hosts.find((h) => h.id === cur.hostId);
                if (host?.status === "offline") return false;
                if (!resolveSessionCapabilities(cur, s.snapshot).canRewind) {
                  return false;
                }
                const msgs = s.snapshot.messagesBySession[cur.id] ?? [];
                return findPreviousRewindTarget(msgs) !== null;
              },
              run: () => {
                const s = ref.current;
                const cur = s.activeSession;
                if (!cur) return;
                const msgs = s.snapshot.messagesBySession[cur.id] ?? [];
                const target = findPreviousRewindTarget(msgs);
                if (!target) return;
                window.dispatchEvent(
                  new CustomEvent(SESSION_REWIND_OPEN_EVENT, {
                    detail: {
                      sessionId: cur.id,
                      cursorId: target.cursorId,
                      messageId: target.messageId,
                    },
                  }),
                );
              },
            },
          ]
        : []),
      ...(hasForkParentSession
        ? [
            {
              id: "session.jump-fork-parent",
              title: "返回分叉父会话",
              category: "导航" as const,
              description: "跳转到创建当前分叉会话的父会话",
              keywords: [
                "fork",
                "parent",
                "lineage",
                "back",
                "分叉",
                "父会话",
                "返回",
              ],
              defaultBindings: [] as readonly string[],
              when: () => {
                const s = ref.current;
                const parentId = resolveForkParentSessionId(s.activeSession);
                return Boolean(
                  parentId &&
                    s.snapshot.sessions.some((item) => item.id === parentId),
                );
              },
              run: () => {
                const s = ref.current;
                const parentId = resolveForkParentSessionId(s.activeSession);
                if (!parentId) return;
                if (s.onSelectSession) s.onSelectSession(parentId);
                else {
                  s.setPrimaryTab("sessions");
                  void s.bridge.selectSession(parentId);
                }
              },
            },
          ]
        : []),
      ...(isActiveWorktreeSession
        ? [
            {
              id: "session.new-in-worktree",
              title: "在此 Worktree 新建会话",
              category: "会话" as const,
              description: "复用当前隔离 Worktree 目录新建草稿会话",
              keywords: [
                "worktree",
                "new",
                "session",
                "reuse",
                "新建",
                "工作树",
                "隔离",
              ],
              defaultBindings: [] as readonly string[],
              run: () => {
                const s = ref.current;
                const cur = s.activeSession;
                if (!cur || cur.isDraft || !cur.cwd) return;
                const git =
                  s.snapshot.gitStatusByCwd[
                    workspaceGitKey(cur.hostId, cur.cwd)
                  ];
                const mainRoot =
                  cur.mainRepoRoot?.trim() ||
                  git?.mainRepoRoot?.trim() ||
                  cur.repoRoot?.trim() ||
                  git?.repoRoot?.trim();
                const project =
                  cur.project?.trim() || pathBaseName(mainRoot) || cur.project;
                const branch =
                  (!git?.detached && git?.branch?.trim()) ||
                  cur.branch?.trim() ||
                  undefined;
                s.setPrimaryTab("sessions");
                void s.bridge.createSession(cur.hostId, project, {
                  mode: "existing-worktree",
                  worktreePath: cur.cwd,
                  ...(branch ? { worktreeBranch: branch } : {}),
                  ...(cur.isManagedWorktree !== undefined
                    ? { isManagedWorktree: cur.isManagedWorktree }
                    : {}),
                });
              },
            },
          ]
        : []),
      ...(hasActiveGitSession
        ? [
            {
              id: "input.toggle-worktree",
              title: "选择 Worktree / 执行环境",
              category: "输入" as const,
              description: "在主仓、已有 Worktree 或新建隔离 Worktree 间选择",
              keywords: [
                "worktree",
                "local",
                "git",
                "env",
                "隔离",
                "工作树",
                "执行环境",
              ],
              defaultBindings: ["mod+shift+w"] as readonly string[],
              inputSafe: true,
              allowRepeat: false,
              when: () =>
                typeof document === "undefined" ||
                !document.querySelector(".modal-backdrop"),
              run: () => {
                window.dispatchEvent(
                  new CustomEvent("metis:git-picker-open", {
                    detail: {
                      source: "shortcut",
                      target: "worktree",
                    },
                  }),
                );
              },
            },
            {
              id: "git.branch-picker",
              title: "切换 / 创建 Git 分支",
              category: "会话" as const,
              description: "打开分支选择器切换或创建本地分支",
              keywords: ["git", "branch", "checkout", "分支", "切换", "创建"],
              defaultBindings: ["mod+shift+b"] as readonly string[],
              inputSafe: true,
              allowRepeat: false,
              when: () =>
                typeof document === "undefined" ||
                !document.querySelector(".modal-backdrop"),
              run: () => {
                window.dispatchEvent(
                  new CustomEvent("metis:git-picker-open", {
                    detail: {
                      source: "shortcut",
                      target: "branch",
                    },
                  }),
                );
              },
            },
          ]
        : []),
      {
        id: "approval.next",
        title: "跳转到下一个待处理",
        category: "审批",
        description: "定位待审批、待回复或运行中会话",
        keywords: [
          "approval",
          "question",
          "attention",
          "pending",
          "待处理",
          "审批",
          "跳转",
        ],
        defaultBindings: ["mod+shift+a"],
        inputSafe: true,
        run: () => ref.current.focusNextAttention(),
      },
      {
        id: "input.cycle-effort",
        title: "切换推理强度",
        category: "输入",
        keywords: ["effort", "reasoning", "thinking", "推理", "强度"],
        defaultBindings: ["mod+shift+e"],
        inputSafe: true,
        when: () =>
          Boolean(ref.current.activeSession) &&
          !ref.current.activeSession?.archived &&
          ref.current.activeSession?.origin !== "subagent",
        run: () =>
          cycleActiveEffort(
            ref.current.snapshot,
            ref.current.activeSession,
            ref.current.bridge,
          ),
      },
      {
        id: "input.quote-selection",
        title: "引用选中内容 / 中断当前运行",
        category: "输入",
        keywords: ["quote", "stop", "abort", "引用", "停止", "中断"],
        defaultBindings: ["mod+."],
        inputSafe: true,
        regions: ["stream", "inspector"],
        run: () => {
          const quoteEvent = new CustomEvent("metis:quote-selection", {
            cancelable: true,
          });
          window.dispatchEvent(quoteEvent);
          if (quoteEvent.defaultPrevented) return;
          const s = ref.current;
          if (s.canvasMode && s.canvasMode !== "session") {
            return;
          }
          if (s.activeSession?.status === "running") {
            void s.bridge.stopSession(s.activeSession.id);
            return;
          }
          focusComposer();
        },
      },
      {
        id: "input.focus-composer",
        title: "聚焦输入框",
        category: "输入",
        keywords: ["composer", "input", "focus", "输入框", "聚焦"],
        defaultBindings: ["i"],
        when: (ctx) => !ctx.hasOverlay && !ctx.isTextInput,
        regions: ["stream", "composer"],
        run: focusComposer,
      },
      {
        id: "chord.sessions",
        title: "前往会话视图",
        chordLabel: "会话",
        category: "导航",
        keywords: ["sessions", "tab", "会话", "视图"],
        defaultBindings: ["g s"],
        when: (ctx) => !ctx.hasOverlay,
        run: () => {
          ref.current.setPrimaryTab("sessions");
          ref.current.kb.focusRegion("stream");
        },
      },
      {
        id: QUICK_SUMMON_COMMAND_ID,
        title: "随手唤起",
        category: "导航",
        description: "随手记一笔、派后台或发起便签问答",
        keywords: [
          "metis",
          "summon",
          "quick",
          "capture",
          "dispatch",
          "ask",
          "随手唤起",
          "记一笔",
          "派后台",
          "随便问",
        ],
        defaultBindings: QUICK_SUMMON_BINDINGS,
        inputSafe: true,
        terminalSafe: true,
        regions: ["quick-summon"],
        run: () => {
          const s = ref.current;
          if (s.onToggleQuickSummon) s.onToggleQuickSummon();
          else if (s.onQuickCapture) s.onQuickCapture();
          else if (s.onOpenWorkLedger) s.onOpenWorkLedger();
          else s.setPrimaryTab("work");
        },
      },
      {
        id: SIDECAR_TOGGLE_COMMAND_ID,
        title: "切换便签问答",
        category: "视图",
        description: "展开或收起便签问答面板",
        keywords: [
          "sidecar",
          "ask",
          "note",
          "便签",
          "问答",
          "随便问",
        ],
        defaultBindings: SIDECAR_TOGGLE_BINDINGS,
        inputSafe: true,
        terminalSafe: true,
        regions: ["sidecar-ask"],
        run: () => {
          ref.current.onToggleSidecar?.();
        },
      },
      {
        id: VIEWPORT_CONTEXT_TOGGLE_COMMAND_ID,
        title: "切换附带当前视野",
        category: "输入",
        description: "切换随手唤起与便签问答是否默认附带当前工作区或文件视野",
        keywords: [
          "viewport",
          "context",
          "sidecar",
          "ask",
          "视野",
          "上下文",
          "便签",
        ],
        defaultBindings: VIEWPORT_CONTEXT_TOGGLE_BINDINGS,
        inputSafe: true,
        run: () => {
          ref.current.onToggleViewportContext?.();
        },
      },
      {
        id: "work.open-ledger",
        title: "前往全局总览",
        chordLabel: "全局总览",
        category: "导航",
        keywords: ["work", "ledger", "overview", "graph", "metis", "全局", "总览", "图谱", "事项"],
        defaultBindings: OVERVIEW_COMMAND_BINDINGS,
        when: (ctx) => !ctx.hasOverlay,
        run: () => {
          const s = ref.current;
          if (s.onOpenWorkLedger) s.onOpenWorkLedger();
          else s.setPrimaryTab("work");
        },
      },
      {
        id: "nav.back-stack",
        title: "返回上一层视图",
        category: "导航",
        description: "按导航栈返回上一层并还原图谱视口位置与筛选",
        keywords: ["back", "return", "nav", "stack", "viewport", "返回", "上一层", "图谱"],
        defaultBindings: NAV_BACK_STACK_BINDINGS,
        when: (ctx) =>
          !ctx.hasOverlay &&
          Boolean(ref.current.onNavBack) &&
          ref.current.canNavBack !== false,
        run: () => {
          ref.current.onNavBack?.();
        },
      },
      {
        id: "nav.back-stack-jump",
        title: "返回上一层视图（快捷跳转）",
        category: "导航",
        defaultBindings: ["ctrl+o"],
        paletteHidden: true,
        when: (ctx) =>
          !ctx.hasOverlay &&
          !ctx.isTextInput &&
          Boolean(ref.current.onNavBack) &&
          ref.current.canNavBack !== false,
        run: () => {
          ref.current.onNavBack?.();
        },
      },
      {
        id: "chord.approval",
        title: "跳转到下一个待处理",
        chordLabel: "下一个待处理",
        category: "审批",
        defaultBindings: ["g a"],
        paletteHidden: true,
        when: (ctx) => !ctx.hasOverlay,
        run: () => ref.current.focusNextAttention(),
      },
      {
        id: "chord.diff",
        title: "查看当前工作区 Diff",
        chordLabel: "Diff",
        category: "审阅",
        description: "在右侧审阅面板打开当前工作区代码改动",
        keywords: ["diff", "changes", "review", "审阅", "改动", "差异"],
        defaultBindings: ["g d"],
        when: (ctx) =>
          !ctx.hasOverlay && !isInspectorDisabledOffSession(ref.current),
        run: () => {
          const s = ref.current;
          if (isInspectorDisabledOffSession(s)) return;
          if (s.canvasMode && s.canvasMode !== "session") {
            if (s.hasInspectorCwd) {
              s.setInspectorTab?.("diff");
              s.setDiffPanelOpen(true);
              requestAnimationFrame(() => s.kb.focusRegion("inspector"));
              return;
            }
            if (!s.activeSession) return;
            s.setPrimaryTab("sessions");
            s.setInspectorTab?.("diff");
            s.setDiffPanelOpen(true);
            requestAnimationFrame(() => s.kb.focusRegion("inspector"));
            return;
          }
          if (
            s.diffPanelOpen &&
            s.inspectorTab === "diff" &&
            s.kb.activeRegion === "inspector"
          ) {
            s.setDiffPanelOpen(false);
            s.setInspectorFullWidth(false);
            s.kb.focusRegion("stream");
            return;
          }
          s.setInspectorTab?.("diff");
          s.setDiffPanelOpen(true);
          requestAnimationFrame(() => s.kb.focusRegion("inspector"));
        },
      },
      {
        id: "chord.files",
        title: "浏览当前工作区文件",
        chordLabel: "文件",
        category: "审阅",
        description: "在右侧审阅面板打开当前工作区文件树",
        keywords: [
          "files",
          "tree",
          "explorer",
          "browse",
          "workspace",
          "文件",
          "目录",
          "工作区",
          "浏览",
        ],
        defaultBindings: ["g f"],
        when: (ctx) =>
          !ctx.hasOverlay && !isInspectorDisabledOffSession(ref.current),
        run: () => {
          const s = ref.current;
          if (isInspectorDisabledOffSession(s)) return;
          if (s.canvasMode && s.canvasMode !== "session") {
            if (!s.hasInspectorCwd) {
              if (!s.activeSession) return;
              s.setPrimaryTab("sessions");
            }
          }
          s.setInspectorTab?.("files");
          s.setDiffPanelOpen(true);
          requestAnimationFrame(() => s.kb.focusRegion("inspector"));
        },
      },
      {
        id: "files.open-external-path",
        title: "打开外部文件 / 路径…",
        category: "审阅",
        description: "输入绝对路径、~/ 路径或选择本机文件以只读预览",
        keywords: [
          "open",
          "file",
          "path",
          "external",
          "host",
          "preview",
          "打开",
          "外部",
          "文件",
          "路径",
          "预览",
        ],
        defaultBindings: [],
        run: () => {
          const s = ref.current;
          if (s.openExternalFile) {
            s.openExternalFile();
            return;
          }
          s.setInspectorTab?.("files");
          s.setDiffPanelOpen(true);
          if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("metis:files-open-path"));
          }
          requestAnimationFrame(() => s.kb.focusRegion("inspector"));
        },
      },
      ...(hasActiveArtifacts
        ? [
            {
              id: "chord.artifacts",
              title: "查看当前会话产物文档",
              chordLabel: "文档",
              category: "审阅" as const,
              description: "在右侧审阅面板打开当前会话的产物文档",
              keywords: [
                "artifact",
                "artifacts",
                "doc",
                "document",
                "plan",
                "文档",
                "产物",
              ],
              defaultBindings: ["g r"] as readonly string[],
              when: (ctx: { hasOverlay: boolean }) =>
                !ctx.hasOverlay &&
                ((ref.current.activeSession?.artifacts?.length ?? 0) > 0 ||
                  (ref.current.activeSession?.artifactCount ?? 0) > 0),
              run: () => {
                const s = ref.current;
                if (s.canvasMode && s.canvasMode !== "session") {
                  if (!s.activeSession) return;
                  s.setPrimaryTab("sessions");
                  if (s.activeSession.id) {
                    s.bridge.markArtifactsRead?.(s.activeSession.id);
                  }
                  s.setInspectorTab?.("artifacts");
                  s.setDiffPanelOpen(true);
                  requestAnimationFrame(() => s.kb.focusRegion("inspector"));
                  return;
                }
                if (
                  s.diffPanelOpen &&
                  s.inspectorTab === "artifacts" &&
                  s.kb.activeRegion === "inspector"
                ) {
                  s.setDiffPanelOpen(false);
                  s.setInspectorFullWidth(false);
                  s.kb.focusRegion("stream");
                  return;
                }
                if (s.activeSession?.id) {
                  s.bridge.markArtifactsRead?.(s.activeSession.id);
                }
                s.setInspectorTab?.("artifacts");
                s.setDiffPanelOpen(true);
                requestAnimationFrame(() => s.kb.focusRegion("inspector"));
              },
            },
          ]
        : []),
      {
        id: "chord.parent-session",
        title: "返回父会话",
        chordLabel: "父会话",
        category: "导航",
        description: "从当前子代理会话跳转回父会话",
        keywords: [
          "parent",
          "subagent",
          "back",
          "up",
          "父会话",
          "子代理",
          "返回",
        ],
        defaultBindings: PARENT_SESSION_COMMAND_BINDINGS,
        when: (ctx) =>
          !ctx.hasOverlay &&
          Boolean(
            ref.current.activeSession?.origin === "subagent" &&
              ref.current.activeSession?.parentSessionId,
          ),
        run: () => {
          const s = ref.current;
          const parentId =
            s.activeSession?.origin === "subagent"
              ? s.activeSession.parentSessionId
              : undefined;
          if (!parentId) return;
          if (s.onSelectSession) s.onSelectSession(parentId);
          else {
            s.setPrimaryTab("sessions");
            void s.bridge.selectSession(parentId);
          }
        },
      },
      {
        id: SUBAGENT_PREV_SIBLING_COMMAND_ID,
        title: "切换到上一个同级子代理",
        chordLabel: "上一个子代理",
        category: "导航",
        description: "在同一父会话的同级子代理间向前切换",
        keywords: [
          "subagent",
          "sibling",
          "prev",
          "previous",
          "子代理",
          "同级",
          "上一个",
        ],
        defaultBindings: SUBAGENT_PREV_SIBLING_BINDINGS,
        when: (ctx) =>
          !ctx.hasOverlay &&
          findSiblingSubagentSessionId(
            ref.current.snapshot.sessions,
            ref.current.activeSession,
            -1,
          ) !== null,
        run: () => {
          const s = ref.current;
          const targetId = findSiblingSubagentSessionId(
            s.snapshot.sessions,
            s.activeSession,
            -1,
          );
          if (!targetId) return;
          if (s.onSelectSession) s.onSelectSession(targetId);
          else {
            s.setPrimaryTab("sessions");
            void s.bridge.selectSession(targetId);
          }
        },
      },
      {
        id: SUBAGENT_NEXT_SIBLING_COMMAND_ID,
        title: "切换到下一个同级子代理",
        chordLabel: "下一个子代理",
        category: "导航",
        description: "在同一父会话的同级子代理间向后切换",
        keywords: [
          "subagent",
          "sibling",
          "next",
          "子代理",
          "同级",
          "下一个",
        ],
        defaultBindings: SUBAGENT_NEXT_SIBLING_BINDINGS,
        when: (ctx) =>
          !ctx.hasOverlay &&
          findSiblingSubagentSessionId(
            ref.current.snapshot.sessions,
            ref.current.activeSession,
            1,
          ) !== null,
        run: () => {
          const s = ref.current;
          const targetId = findSiblingSubagentSessionId(
            s.snapshot.sessions,
            s.activeSession,
            1,
          );
          if (!targetId) return;
          if (s.onSelectSession) s.onSelectSession(targetId);
          else {
            s.setPrimaryTab("sessions");
            void s.bridge.selectSession(targetId);
          }
        },
      },
      {
        id: "chord.terminal",
        title: "切换底部终端",
        chordLabel: "终端",
        category: "视图",
        defaultBindings: ["g t"],
        paletteHidden: true,
        when: (ctx) => !ctx.hasOverlay,
        run: () => toggleTerminal(false),
      },
      {
        id: "chord.models",
        title: "打开模型设置",
        category: "视图",
        keywords: ["models", "provider", "settings", "模型", "设置"],
        defaultBindings: [],
        when: (ctx) => !ctx.hasOverlay,
        run: () => ref.current.openSettings("models"),
      },
      {
        id: "chord.skills",
        title: "打开技能管理",
        category: "视图",
        keywords: ["skills", "skill", "agentskills", "技能", "安装", "设置"],
        defaultBindings: [],
        when: (ctx) => !ctx.hasOverlay,
        run: () => ref.current.openSettings("skills"),
      },
      ...(hasActivePlan
        ? [
            {
              id: "chord.plan",
              title: "展开 / 收起执行计划",
              chordLabel: "计划",
              category: "视图" as const,
              description: "展开或收起当前会话的执行计划条",
              keywords: ["plan", "steps", "checklist", "计划", "步骤"],
              defaultBindings: ["g l"] as readonly string[],
              when: (ctx: { hasOverlay: boolean }) =>
                !ctx.hasOverlay &&
                Boolean(ref.current.activeSession?.plan?.entries.length),
              run: () => {
                window.dispatchEvent(new CustomEvent("metis:plan-strip-toggle"));
              },
            },
          ]
        : []),
      ...(hasActiveExtraOptions
        ? [
            {
              id: "chord.sessionOptions",
              title: "打开会话选项",
              chordLabel: "选项",
              category: "视图" as const,
              description: "展开或关闭当前会话的扩展配置选项弹层",
              keywords: ["options", "config", "settings", "选项", "配置"],
              defaultBindings: ["g o"] as readonly string[],
              when: (ctx: { hasOverlay: boolean }) =>
                !ctx.hasOverlay &&
                getExtraSessionConfigOptions(
                  ref.current.activeSession?.configOptions,
                ).length > 0,
              run: () => {
                window.dispatchEvent(
                  new CustomEvent("metis:session-options-toggle"),
                );
              },
            },
          ]
        : []),
      ...(hasActiveQuota
        ? [
            {
              id: "chord.quota",
              title: "查看订阅配额",
              chordLabel: "配额",
              category: "视图" as const,
              description: "展开或关闭底部状态栏常驻订阅配额详情弹层",
              keywords: ["quota", "usage", "limit", "配额", "额度"],
              defaultBindings: ["g q"] as readonly string[],
              when: (ctx: { hasOverlay: boolean }) =>
                !ctx.hasOverlay &&
                hasResidentOrSessionQuota(
                  ref.current.snapshot,
                  ref.current.activeSession,
                ),
              run: () => {
                window.dispatchEvent(
                  new CustomEvent("metis:quota-popover-toggle"),
                );
              },
            },
          ]
        : []),
      ...(hasThemeToggle
        ? [
            {
              id: "view.toggle-theme",
              title: "切换深色 / 浅色主题",
              category: "视图" as const,
              keywords: [
                "theme",
                "dark",
                "light",
                "appearance",
                "主题",
                "深色",
                "浅色",
              ],
              defaultBindings: [] as readonly string[],
              run: () => ref.current.onToggleTheme?.(),
            },
          ]
        : []),
      {
        id: "workbench.refresh",
        title: "刷新工作台 / 同步全部节点",
        category: "连接与同步",
        description: "重新同步全部在线节点状态、会话列表与当前对话",
        keywords: [
          "refresh",
          "resync",
          "sync",
          "reload",
          "workbench",
          "nodes",
          "刷新",
          "同步",
          "工作台",
          "节点",
        ],
        defaultBindings: [],
        run: () => {
          void ref.current.bridge.refreshWorkbench();
        },
      },
      {
        id: "node.reconnect",
        title: "立即重连当前节点",
        category: "连接与同步",
        description: "跳过退避等待，立即重建当前活动节点连接并重新同步",
        keywords: [
          "reconnect",
          "retry",
          "node",
          "host",
          "connect",
          "重连",
          "节点",
          "主机",
          "连接",
        ],
        defaultBindings: [],
        when: () =>
          Boolean(
            ref.current.activeNodeId || ref.current.snapshot.hosts[0]?.id,
          ),
        run: () => {
          const s = ref.current;
          const targetHostId = s.activeNodeId || s.snapshot.hosts[0]?.id;
          if (!targetHostId) return;
          void s.bridge.reconnectHost(targetHostId);
        },
      },
      {
        id: "view.zoom-in",
        title: "放大界面",
        category: "视图",
        keywords: ["zoom", "in", "scale", "放大", "缩放"],
        defaultBindings: ["mod+=", "mod++"],
        inputSafe: true,
        run: () => stepZoom(0.1),
      },
      {
        id: "view.zoom-out",
        title: "缩小界面",
        category: "视图",
        keywords: ["zoom", "out", "scale", "缩小", "缩放"],
        defaultBindings: ["mod+-"],
        inputSafe: true,
        run: () => stepZoom(-0.1),
      },
      {
        id: "view.zoom-reset",
        title: "重置界面缩放",
        category: "视图",
        keywords: ["zoom", "reset", "scale", "重置", "缩放"],
        defaultBindings: ["mod+0"],
        inputSafe: true,
        run: () => void ref.current.bridge.setZoomFactor(1),
      },
      {
        id: "nav.cycle-region",
        title: "循环切换焦点区域",
        category: "导航",
        keywords: ["focus", "region", "cycle", "焦点", "区域"],
        defaultBindings: ["f6"],
        inputSafe: true,
        terminalSafe: true,
        run: () => {
          const s = ref.current;
          const regions: FocusRegionId[] = [];
          if (s.sidebarOpen) regions.push("sidebar");
          regions.push("stream");
          if (s.primaryTab === "sessions" && s.composerTextareaRef.current)
            regions.push("composer");
          if (
            s.primaryTab === "sessions" &&
            document.querySelector(
              '[data-focus-region="bottom-dock"], [data-testid="approval-dock"], [data-testid="question-dock"]',
            )
          ) {
            regions.push("bottom-dock");
          }
          if (s.diffPanelOpen) regions.push("inspector");
          if (s.terminalOpen) regions.push("terminal");
          if (s.sidecarOpen) regions.push("sidecar-ask");
          const idx = regions.indexOf(s.kb.activeRegion);
          const next = regions[(idx + 1) % regions.length] ?? "stream";
          if (
            next === "sidebar" &&
            !s.kb.sidebarCursorId &&
            s.snapshot.activeSessionId
          ) {
            s.kb.setSidebarCursorId(s.snapshot.activeSessionId);
          }
          if (
            next === "terminal" &&
            s.sharedBottomDock &&
            s.bottomDockActiveTab !== "terminal"
          ) {
            s.onActivateBottomDockTab?.("terminal");
            requestAnimationFrame(() => s.kb.focusRegion("terminal"));
            return;
          }
          if (
            next === "sidecar-ask" &&
            s.sharedBottomDock &&
            s.bottomDockActiveTab !== "sidecar"
          ) {
            s.onActivateBottomDockTab?.("sidecar");
            requestAnimationFrame(() => s.kb.focusRegion("sidecar-ask"));
            return;
          }
          s.kb.focusRegion(next);
        },
      },
  ];
}

export function useDesktopCommands(bindings: DesktopCommandBindings): void {
  const kb = useKeyboard();
  const ref = useRef<DesktopCommandBindings & { kb: KeyboardContextValue }>({
    ...bindings,
    kb,
  });
  ref.current = { ...bindings, kb };

  const isSubagentSession = bindings.activeSession?.origin === "subagent";
  const hasSubagentParent = Boolean(
    isSubagentSession && bindings.activeSession?.parentSessionId,
  );
  const hasActiveSession = Boolean(
    bindings.activeSession && !bindings.activeSession.isDraft,
  );
  const activeGitStatus = bindings.activeSession?.cwd
    ? bindings.snapshot.gitStatusByCwd[
        workspaceGitKey(
          bindings.activeSession.hostId,
          bindings.activeSession.cwd,
        )
      ]
    : undefined;
  const hasActiveGitSession = Boolean(
    bindings.activeSession &&
      !isSubagentSession &&
      (activeGitStatus
        ? activeGitStatus.isGitRepo
        : Boolean(bindings.activeSession.branch?.trim())),
  );
  const isActiveWorktreeSession = Boolean(
    bindings.activeSession &&
      !bindings.activeSession.isDraft &&
      !isSubagentSession &&
      (bindings.activeSession.isWorktree || activeGitStatus?.isWorktree),
  );
  const hasActiveQuota = hasResidentOrSessionQuota(
    bindings.snapshot,
    bindings.activeSession,
  );
  const hasActivePlan = Boolean(
    bindings.activeSession &&
      !bindings.activeSession.archived &&
      bindings.activeSession.plan &&
      bindings.activeSession.plan.entries.length > 0,
  );
  const hasActiveExtraOptions = Boolean(
    bindings.activeSession &&
      !bindings.activeSession.archived &&
      bindings.activeSession.origin !== "subagent" &&
      getExtraSessionConfigOptions(bindings.activeSession.configOptions).length >
        0,
  );
  const hasActiveArtifacts = Boolean(
    bindings.activeSession &&
      ((bindings.activeSession.artifacts?.length ?? 0) > 0 ||
        (bindings.activeSession.artifactCount ?? 0) > 0),
  );
  const hasThemeToggle = Boolean(bindings.onToggleTheme);
  const activeHostOffline = Boolean(
    bindings.activeSession &&
      bindings.snapshot.hosts.find(
        (h) => h.id === bindings.activeSession?.hostId,
      )?.status === "offline",
  );
  const activeCaps = resolveSessionCapabilities(
    bindings.activeSession,
    bindings.snapshot,
  );
  const activeMsgs = bindings.activeSession
    ? (bindings.snapshot.messagesBySession[bindings.activeSession.id] ?? [])
    : [];
  const activeMutatable = Boolean(
    bindings.activeSession &&
      !bindings.activeSession.isDraft &&
      !bindings.activeSession.archived &&
      bindings.activeSession.origin !== "subagent" &&
      !isSessionBusyStatus(bindings.activeSession.status) &&
      !activeHostOffline,
  );
  const canForkActiveSession = Boolean(
    activeMutatable &&
      activeCaps.canFork &&
      activeMsgs.some((m) => m.role === "assistant" && !m.streaming && !m.receipt),
  );
  const canRewindActiveSession = Boolean(
    activeMutatable &&
      activeCaps.canRewind &&
      findPreviousRewindTarget(activeMsgs) !== null,
  );
  const forkParentId = resolveForkParentSessionId(bindings.activeSession);
  const hasForkParentSession = Boolean(
    forkParentId &&
      bindings.snapshot.sessions.some((item) => item.id === forkParentId),
  );

  useEffect(() => {
    const cmds = createDesktopCommands(ref, {
      hasActiveSession,
      hasActiveGitSession,
      isActiveWorktreeSession,
      canForkActiveSession,
      canRewindActiveSession,
      hasForkParentSession,
      hasActiveQuota,
      hasActivePlan,
      hasActiveExtraOptions,
      hasActiveArtifacts,
      hasThemeToggle,
    });
    return kb.registerCommands(cmds);
  }, [
    hasActiveSession,
    hasActiveGitSession,
    isActiveWorktreeSession,
    canForkActiveSession,
    canRewindActiveSession,
    hasForkParentSession,
    hasActiveQuota,
    hasActivePlan,
    hasActiveExtraOptions,
    hasActiveArtifacts,
    hasSubagentParent,
    hasThemeToggle,
    kb.registerCommands,
  ]);
}
