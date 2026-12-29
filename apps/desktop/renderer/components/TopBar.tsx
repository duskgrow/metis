import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Bell,
  CheckCircle2,
  ChevronRight,
  Columns2,
  Compass,
  Folder,
  FolderPlus,
  GitBranch,
  Laptop,
  MessageSquare,
  PanelLeft,
  Plus,
  Search,
  Server,
  Settings,
  Sparkles,
  Terminal,
  X,
} from "lucide-react";
import { MetisBridgeContext } from "../bridge/context";
import {
  isInternalMetisControlCwd,
  normalizeWorkspacePath,
  sameWorkspacePath,
} from "../bridge/path-utils";
import { resolveSessionRuntimeCapabilities } from "../bridge/session-runtime";
import type {
  CanvasMode,
  DesktopSnapshot,
  HostNode,
  PrimaryTab,
  SessionItem,
  WorkId,
  WorkRecordDto,
} from "../bridge/types";
import { useKeyboard, useRegisterOverlay } from "../keyboard/context";
import {
  getCommandPrimaryBinding,
  QUICK_SUMMON_COMMAND_ID,
  TERMINAL_TOGGLE_COMMAND_ID,
} from "../keyboard/registry";
import {
  buildUnifiedAttentionItems,
  type UnifiedAttentionItem,
} from "./attention-summary";
import {
  collectHostWorkMap,
  extractWorkWorkspaces,
} from "./bridge-view-utils";
import {
  formatHostStatusShort,
  hostStatusDotClass,
} from "./host-status-utils";
import {
  SearchablePickerPopover,
  type SearchablePickerItem,
} from "./primitives/index";
import type { SettingsTab } from "./SettingsModal";
import {
  buildSubagentForest,
  getSubagentDisplayTitle,
  isSubagentSession,
  sortSessionsByPriority,
} from "./sidebar-subagent-utils";
import { WorkStatusMark } from "./WorkStatusMark";
import { WORK_STATUS_LABEL, formatWorkRoleLabel } from "./work-view-utils";

export interface TopBarProps {
  snapshot: DesktopSnapshot;
  activeSession: SessionItem | null;
  activeNodeId?: string;
  canvasMode?: CanvasMode;
  primaryTab?: PrimaryTab | "archive";
  activeWorkTitle?: string | null;
  /** Optional active work id for L2 work_item breadcrumb resolution. */
  selectedWorkId?: WorkId | null;
  /** Optional active work host id for L2 work_item breadcrumb resolution. */
  selectedWorkHostId?: string | null;
  /** Optional active host scope ("all" or hostId) for L0 scoped breadcrumb. */
  hostScope?: string;
  /** Optional focused project filter on L0 work_ledger. */
  focusedProject?: string | null;
  sidebarOpen: boolean;
  inspectorFull?: boolean;
  diffPanelOpen: boolean;
  terminalOpen: boolean;
  quickSummonOpen?: boolean;
  codeWorkspaceEnabled?: boolean;
  onToggleSidebar: () => void;
  onToggleDiffPanel: () => void;
  onToggleTerminal: () => void;
  onOpenQuickSummon?: () => void;
  onOpenCommandPalette: () => void;
  onSelectAttentionSession: (sessionId: string) => void;
  onSelectAttentionWork?: (workId: WorkId, hostId?: string) => void;
  /** New Wave-2 optional breadcrumb navigation & action callbacks (all have smart fallbacks). */
  onSelectWorkLedger?: () => void;
  onChangeHostScope?: (scope: string) => void;
  onSelectProject?: (project: string, hostId: string) => void;
  onSelectWorkId?: (workId: WorkId, hostId?: string) => void;
  onSelectSession?: (sessionId: string) => void;
  onCreateSession?: (hostId: string, project: string) => void;
  onCreateWorkSession?: (
    work: WorkRecordDto,
    cwd?: string | null,
    hostId?: string,
  ) => void;
  onQuickNewWork?: () => void;
  onPickProjectFolder?: (hostId: string) => void;
  onOpenSettings?: (tab?: SettingsTab) => void;
  onRenameSession?: (sessionId: string, title: string) => void;
  onDetachDraftWork?: (sessionId: string) => void;
}

type BreadcrumbPickerKind = "host" | "project" | "work" | "session";

interface RegisteredProjectEntry {
  readonly id: string;
  readonly project: string;
  readonly cwd?: string;
  readonly isGitRepo: boolean;
}

function getRegisteredHostProjects(host: HostNode | null): RegisteredProjectEntry[] {
  if (!host) return [];
  if (host.workspaceEntries !== undefined) {
    const raw = host.workspaceEntries.filter(
      (entry) =>
        entry.isManagedWorktree !== true && !isInternalMetisControlCwd(entry.cwd),
    );
    const primaryCwds = new Set<string>();
    for (const entry of raw) {
      if (entry.isWorktree !== true && entry.cwd) {
        const norm = normalizeWorkspacePath(entry.cwd);
        if (norm) primaryCwds.add(norm);
      }
    }
    const seen = new Set<string>();
    const out: RegisteredProjectEntry[] = [];
    for (const entry of raw) {
      if (entry.isWorktree === true) {
        const mainRoot = entry.mainRepoRoot?.trim();
        if (mainRoot && primaryCwds.has(normalizeWorkspacePath(mainRoot))) {
          continue;
        }
      }
      const key = `${entry.project.toLowerCase()}::${normalizeWorkspacePath(entry.cwd)}`;
      if (!entry.project || seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: entry.id || entry.project,
        project: entry.project,
        cwd: entry.cwd,
        isGitRepo: Boolean(entry.isGitRepo),
      });
    }
    return out;
  }
  return host.projects.map((project) => ({
    id: project,
    project,
    isGitRepo: false,
  }));
}

function sessionMatchesProject(
  session: SessionItem,
  project: string,
  registeredCwd?: string,
): boolean {
  if (registeredCwd && session.cwd) {
    if (sameWorkspacePath(session.cwd, registeredCwd)) return true;
    const mainRoot = session.isWorktree
      ? session.mainRepoRoot || session.repoRoot
      : undefined;
    if (mainRoot && sameWorkspacePath(mainRoot, registeredCwd)) return true;
  }
  return session.project.toLowerCase() === project.toLowerCase();
}

export function TopBar({
  snapshot,
  activeSession,
  activeNodeId = "",
  canvasMode,
  primaryTab = "sessions",
  activeWorkTitle = null,
  selectedWorkId = null,
  selectedWorkHostId = null,
  hostScope = "all",
  focusedProject = null,
  sidebarOpen,
  inspectorFull = false,
  diffPanelOpen,
  terminalOpen,
  quickSummonOpen = false,
  codeWorkspaceEnabled = true,
  onToggleSidebar,
  onToggleDiffPanel,
  onToggleTerminal,
  onOpenQuickSummon,
  onOpenCommandPalette,
  onSelectAttentionSession,
  onSelectAttentionWork,
  onSelectWorkLedger,
  onChangeHostScope,
  onSelectProject,
  onSelectWorkId,
  onSelectSession,
  onCreateSession,
  onCreateWorkSession,
  onQuickNewWork,
  onPickProjectFolder,
  onOpenSettings,
  onRenameSession,
  onDetachDraftWork,
}: TopBarProps) {
  const bridgeCtx = useContext(MetisBridgeContext);
  const bridge = bridgeCtx?.bridge;
  const { commands, isMac } = useKeyboard();
  const [attentionOpen, setAttentionOpen] = useState(false);
  const [openPicker, setOpenPicker] = useState<BreadcrumbPickerKind | null>(
    null,
  );
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(
    null,
  );
  const [renameDraft, setRenameDraft] = useState("");
  const renameInputRef = useRef<HTMLInputElement | null>(null);
  const renameComposingRef = useRef(false);
  const renameCommittedRef = useRef(false);
  const renameCancelledRef = useRef(false);

  useRegisterOverlay(attentionOpen);
  const attentionRef = useRef<HTMLDivElement>(null);
  const hostSepRef = useRef<HTMLButtonElement | null>(null);
  const projectSepRef = useRef<HTMLButtonElement | null>(null);
  const workSepRef = useRef<HTMLButtonElement | null>(null);
  const sessionSepRef = useRef<HTMLButtonElement | null>(null);

  void inspectorFull;

  const effectiveMode: CanvasMode =
    canvasMode ??
    (primaryTab === "work"
      ? activeWorkTitle || selectedWorkId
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
    hasActivity,
  } = useMemo(() => buildUnifiedAttentionItems(snapshot), [snapshot]);

  const orbTone =
    blockingCount > 0
      ? "attention"
      : runningCount > 0
        ? "running"
        : "idle";

  const hiddenHostSet = useMemo(
    () => new Set(snapshot.hiddenHostIds ?? []),
    [snapshot.hiddenHostIds],
  );
  const visibleHosts = useMemo(
    () =>
      snapshot.hosts.filter(
        (h) => !hiddenHostSet.has(h.id) && h.lifecycle !== "hidden",
      ),
    [hiddenHostSet, snapshot.hosts],
  );

  const effectiveHost: HostNode | null = useMemo(() => {
    const preferredId =
      effectiveMode === "session" && activeSession
        ? activeSession.hostId
        : effectiveMode === "work_item" && selectedWorkHostId
          ? selectedWorkHostId
          : effectiveMode === "work_ledger" && hostScope && hostScope !== "all"
            ? hostScope
            : activeNodeId || snapshot.activeWorkspace?.hostId || "";
    return (
      (preferredId
        ? visibleHosts.find((h) => h.id === preferredId)
        : undefined) ??
      visibleHosts.find((h) => h.isLocal) ??
      visibleHosts[0] ??
      null
    );
  }, [
    activeNodeId,
    activeSession,
    effectiveMode,
    hostScope,
    selectedWorkHostId,
    snapshot.activeWorkspace?.hostId,
    visibleHosts,
  ]);

  const hostWorkState = effectiveHost
    ? snapshot.workByNode?.[effectiveHost.id]
    : undefined;

  const hostWorkMap = useMemo(
    () => collectHostWorkMap(hostWorkState),
    [hostWorkState],
  );

  const hostBindings = useMemo(
    () => hostWorkState?.bridge?.sessionBindings ?? {},
    [hostWorkState],
  );

  const resolvedWork: WorkRecordDto | null = useMemo(() => {
    if (effectiveMode === "work_item") {
      if (selectedWorkId) {
        const direct = hostWorkMap.get(selectedWorkId);
        if (direct) return direct;
        for (const state of Object.values(snapshot.workByNode ?? {})) {
          const found = collectHostWorkMap(state).get(selectedWorkId);
          if (found) return found;
        }
      }
      if (activeWorkTitle) {
        for (const w of hostWorkMap.values()) {
          if (w.title === activeWorkTitle) return w;
        }
        for (const state of Object.values(snapshot.workByNode ?? {})) {
          for (const w of collectHostWorkMap(state).values()) {
            if (w.title === activeWorkTitle) return w;
          }
        }
      }
      return null;
    }
    if (effectiveMode === "session" && activeSession) {
      const boundId = activeSession.isDraft
        ? activeSession.pendingWorkId
        : (hostBindings[activeSession.id] ?? activeSession.workId);
      if (!boundId) return null;
      return hostWorkMap.get(boundId) ?? null;
    }
    return null;
  }, [
    activeSession,
    activeWorkTitle,
    effectiveMode,
    hostBindings,
    hostWorkMap,
    selectedWorkId,
    snapshot.workByNode,
  ]);

  const registeredProjects = useMemo(
    () => getRegisteredHostProjects(effectiveHost),
    [effectiveHost],
  );

  const effectiveProject = useMemo(() => {
    if (effectiveMode === "session" && activeSession) {
      return activeSession.project?.trim() || "";
    }
    if (effectiveMode === "work_item") {
      if (resolvedWork) {
        const ws = extractWorkWorkspaces(resolvedWork);
        if (ws[0]) return ws[0];
      }
      return focusedProject?.trim() || "";
    }
    return focusedProject?.trim() || "";
  }, [activeSession, effectiveMode, focusedProject, resolvedWork]);

  const matchedRegisteredProject = useMemo(
    () =>
      registeredProjects.find(
        (p) => p.project.toLowerCase() === effectiveProject.toLowerCase(),
      ) ?? null,
    [effectiveProject, registeredProjects],
  );

  const isSingleMachineHealthy =
    visibleHosts.length <= 1 &&
    Boolean(effectiveHost?.isLocal) &&
    effectiveHost?.status === "online";

  const isLedgerScoped =
    effectiveMode === "work_ledger" &&
    (Boolean(hostScope && hostScope !== "all") ||
      Boolean(effectiveProject.length > 0));

  const isActiveSubagent = Boolean(
    activeSession && isSubagentSession(activeSession),
  );
  const subagentParentSession = useMemo(() => {
    if (!isActiveSubagent || !activeSession?.parentSessionId) return null;
    return (
      snapshot.sessions.find((s) => s.id === activeSession.parentSessionId) ??
      null
    );
  }, [activeSession?.parentSessionId, isActiveSubagent, snapshot.sessions]);

  const activeSessionCanRename = activeSession
    ? resolveSessionRuntimeCapabilities(
        activeSession,
        snapshot.externalEnginesByNode?.[activeSession.hostId],
        snapshot.runtimeEnginesByNode?.[activeSession.hostId],
      ).canRename
    : false;

  const canInlineRenameSession = Boolean(
    effectiveMode === "session" &&
      activeSession &&
      !activeSession.isDraft &&
      !isActiveSubagent &&
      !activeSession.archived &&
      activeSessionCanRename,
  );

  const isRenamingActiveSession = Boolean(
    canInlineRenameSession &&
      activeSession &&
      renamingSessionId === activeSession.id,
  );

  useEffect(() => {
    if (!isRenamingActiveSession) return;
    renameCancelledRef.current = false;
    renameCommittedRef.current = false;
    renameComposingRef.current = false;
    const frame = requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
    return () => cancelAnimationFrame(frame);
  }, [isRenamingActiveSession]);

  useEffect(() => {
    if (renamingSessionId && renamingSessionId !== activeSession?.id) {
      setRenamingSessionId(null);
    }
  }, [activeSession?.id, renamingSessionId]);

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

  const togglePicker = useCallback((kind: BreadcrumbPickerKind) => {
    setAttentionOpen(false);
    setOpenPicker((cur) => (cur === kind ? null : kind));
  }, []);

  const closePicker = useCallback(() => {
    setOpenPicker(null);
  }, []);

  const handleGoOverview = useCallback(() => {
    setOpenPicker(null);
    onSelectWorkLedger?.();
  }, [onSelectWorkLedger]);

  const handleFocusHost = useCallback(
    (hostId: string) => {
      onChangeHostScope?.(hostId);
      onSelectWorkLedger?.();
    },
    [onChangeHostScope, onSelectWorkLedger],
  );

  const handleFocusProject = useCallback(
    (project: string, hostId: string) => {
      if (onSelectProject) {
        onSelectProject(project, hostId);
        return;
      }
      const entry = registeredProjects.find(
        (p) => p.project.toLowerCase() === project.toLowerCase(),
      );
      if (bridge && entry?.cwd) {
        void bridge.selectWorkspace(
          { hostId, project: entry.project, cwd: entry.cwd },
          { selectRecentSession: true },
        );
        return;
      }
      onSelectWorkLedger?.();
    },
    [bridge, onSelectProject, onSelectWorkLedger, registeredProjects],
  );

  const handleNavigateWork = useCallback(
    (workId: WorkId, hostId?: string) => {
      if (onSelectWorkId) {
        onSelectWorkId(workId, hostId);
      } else if (onSelectAttentionWork) {
        onSelectAttentionWork(workId, hostId);
      }
    },
    [onSelectAttentionWork, onSelectWorkId],
  );

  const handleNavigateSession = useCallback(
    (sessionId: string) => {
      if (onSelectSession) {
        onSelectSession(sessionId);
      } else {
        onSelectAttentionSession(sessionId);
      }
    },
    [onSelectAttentionSession, onSelectSession],
  );

  const handleCreateProjectSession = useCallback(
    (hostId: string, project: string) => {
      if (onCreateSession) {
        onCreateSession(hostId, project);
      } else {
        void bridge?.createSession(hostId, project);
      }
    },
    [bridge, onCreateSession],
  );

  const handleCreateBoundWorkSession = useCallback(
    (work: WorkRecordDto, hostId: string) => {
      const wsName = extractWorkWorkspaces(work)[0] ?? effectiveProject;
      const wsEntry = registeredProjects.find(
        (p) => p.project.toLowerCase() === wsName.toLowerCase(),
      );
      if (onCreateWorkSession) {
        onCreateWorkSession(work, wsEntry?.cwd ?? null, hostId);
        return;
      }
      void bridge?.createSession(hostId, wsName || undefined, undefined, {
        pendingWorkId: work.id,
      });
    },
    [bridge, effectiveProject, onCreateWorkSession, registeredProjects],
  );

  const handleAddWorkspace = useCallback(
    (hostId: string) => {
      closePicker();
      if (onPickProjectFolder) {
        onPickProjectFolder(hostId);
      } else {
        void bridge?.createWorkspace(hostId);
      }
    },
    [bridge, closePicker, onPickProjectFolder],
  );

  const handleDetachDraft = useCallback(() => {
    if (!activeSession?.isDraft || !activeSession.pendingWorkId) return;
    if (onDetachDraftWork) {
      onDetachDraftWork(activeSession.id);
    } else {
      bridge?.setDraftPendingWorkId?.(activeSession.id, null);
    }
  }, [activeSession, bridge, onDetachDraftWork]);

  const commitInlineRename = useCallback(() => {
    if (
      renameCancelledRef.current ||
      renameCommittedRef.current ||
      !activeSession
    ) {
      return;
    }
    renameCommittedRef.current = true;
    const trimmed = renameDraft.trim();
    setRenamingSessionId(null);
    if (trimmed && trimmed !== activeSession.title) {
      if (onRenameSession) {
        onRenameSession(activeSession.id, trimmed);
      } else {
        void bridge?.renameSession(activeSession.id, trimmed);
      }
    }
  }, [activeSession, bridge, onRenameSession, renameDraft]);

  // Project-scoped works & sessions for ›₃ and ›₄ pickers
  const projectWorksAndSessions = useMemo(() => {
    if (!effectiveHost || !effectiveProject) {
      return {
        activeWorks: [] as WorkRecordDto[],
        doneWorks: [] as WorkRecordDto[],
        independentSessions: [] as SessionItem[],
        workSessions: [] as SessionItem[],
      };
    }
    const targetProjLower = effectiveProject.toLowerCase();
    const activeWorks: WorkRecordDto[] = [];
    const doneWorks: WorkRecordDto[] = [];
    for (const work of hostWorkMap.values()) {
      if (work.status === "composted" || work.status === "superseded") continue;
      const wsList = extractWorkWorkspaces(work);
      if (!wsList.some((w) => w.toLowerCase() === targetProjLower)) continue;
      if (work.status === "done") doneWorks.push(work);
      else activeWorks.push(work);
    }
    const statusOrder: Readonly<Record<string, number>> = {
      blocked: 0,
      plan_review: 1,
      review: 2,
      active: 3,
      ready: 4,
      shaping: 5,
      done: 6,
    };
    const sortByWorkStatus = (a: WorkRecordDto, b: WorkRecordDto) => {
      const ra = statusOrder[a.status] ?? 9;
      const rb = statusOrder[b.status] ?? 9;
      if (ra !== rb) return ra - rb;
      return b.updatedAt.localeCompare(a.updatedAt);
    };
    activeWorks.sort(sortByWorkStatus);
    doneWorks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    const hostNonArchived = snapshot.sessions.filter(
      (s) =>
        !s.archived &&
        s.hostId === effectiveHost.id &&
        s.origin !== "sidecar" &&
        !isSubagentSession(s) &&
        !isInternalMetisControlCwd(s.cwd),
    );
    const forest = buildSubagentForest(hostNonArchived);
    const draft =
      snapshot.draftSession && snapshot.draftSession.hostId === effectiveHost.id
        ? snapshot.draftSession
        : null;

    const independentRaw = hostNonArchived.filter((s) => {
      const boundId = hostBindings[s.id] ?? s.workId;
      if (boundId && hostWorkMap.has(boundId)) return false;
      return sessionMatchesProject(
        s,
        effectiveProject,
        matchedRegisteredProject?.cwd,
      );
    });
    const independentSorted = sortSessionsByPriority(independentRaw, forest);
    const independentSessions =
      draft &&
      !draft.pendingWorkId &&
      sessionMatchesProject(
        draft,
        effectiveProject,
        matchedRegisteredProject?.cwd,
      )
        ? [draft, ...independentSorted]
        : independentSorted;

    let workSessions: SessionItem[] = [];
    if (resolvedWork) {
      const boundRaw = hostNonArchived.filter(
        (s) => (hostBindings[s.id] ?? s.workId) === resolvedWork.id,
      );
      const boundSorted = sortSessionsByPriority(boundRaw, forest);
      workSessions =
        draft && draft.pendingWorkId === resolvedWork.id
          ? [draft, ...boundSorted]
          : boundSorted;
    }

    return { activeWorks, doneWorks, independentSessions, workSessions };
  }, [
    effectiveHost,
    effectiveProject,
    hostBindings,
    hostWorkMap,
    matchedRegisteredProject?.cwd,
    resolvedWork,
    snapshot.draftSession,
    snapshot.sessions,
  ]);

  const handleJumpIndependent = useCallback(() => {
    if (!effectiveHost || !effectiveProject) return;
    const latest = projectWorksAndSessions.independentSessions[0];
    if (latest) {
      handleNavigateSession(latest.id);
    } else {
      handleCreateProjectSession(effectiveHost.id, effectiveProject);
    }
  }, [
    effectiveHost,
    effectiveProject,
    handleCreateProjectSession,
    handleNavigateSession,
    projectWorksAndSessions.independentSessions,
  ]);

  // Picker items
  const hostPickerItems = useMemo<readonly SearchablePickerItem[]>(
    () =>
      visibleHosts.map((host) => ({
        id: host.id,
        label: host.name,
        subtitle:
          host.status !== "online"
            ? formatHostStatusShort(host.status)
            : host.isLocal
              ? "本机"
              : "远端节点",
        icon: host.isLocal ? <Laptop size={13} /> : <Server size={13} />,
        badge:
          host.status !== "online" ? (
            <span
              className={`status-dot ${hostStatusDotClass(host.status)}`}
              aria-hidden="true"
            />
          ) : undefined,
        selected: host.id === effectiveHost?.id,
      })),
    [effectiveHost?.id, visibleHosts],
  );

  const projectPickerItems = useMemo<readonly SearchablePickerItem[]>(
    () =>
      registeredProjects.map((proj) => ({
        id: proj.project,
        label: proj.project,
        ...(proj.cwd ? { subtitle: proj.cwd } : {}),
        icon: proj.isGitRepo ? <GitBranch size={12} /> : <Folder size={12} />,
        selected: proj.project.toLowerCase() === effectiveProject.toLowerCase(),
      })),
    [effectiveProject, registeredProjects],
  );

  const workPickerItems = useMemo<readonly SearchablePickerItem[]>(() => {
    const items: SearchablePickerItem[] = [
      {
        id: "__independent__",
        label: "独立对话",
        icon: <MessageSquare size={12} />,
        badge:
          projectWorksAndSessions.independentSessions.length > 0 ? (
            <span className="tnum">
              {projectWorksAndSessions.independentSessions.length}
            </span>
          ) : undefined,
        selected: effectiveMode === "session" && !resolvedWork,
        keywords: "独立 对话 independent chat",
      },
    ];
    for (const work of projectWorksAndSessions.activeWorks) {
      items.push({
        id: work.id,
        label: work.title,
        group: "活跃事项",
        icon: <WorkStatusMark status={work.status} size={12} decorative />,
        badge: WORK_STATUS_LABEL[work.status],
        selected: resolvedWork?.id === work.id,
        keywords: `${work.title} ${work.summary ?? ""} ${WORK_STATUS_LABEL[work.status]}`,
      });
    }
    for (const work of projectWorksAndSessions.doneWorks) {
      items.push({
        id: work.id,
        label: work.title,
        group: "已完成",
        icon: <WorkStatusMark status={work.status} size={12} decorative />,
        badge: WORK_STATUS_LABEL[work.status],
        selected: resolvedWork?.id === work.id,
        tone: "muted",
      });
    }
    return items;
  }, [
    effectiveMode,
    projectWorksAndSessions.activeWorks,
    projectWorksAndSessions.doneWorks,
    projectWorksAndSessions.independentSessions.length,
    resolvedWork,
  ]);

  const sessionPickerItems = useMemo<readonly SearchablePickerItem[]>(() => {
    const list = resolvedWork
      ? projectWorksAndSessions.workSessions
      : projectWorksAndSessions.independentSessions;
    return list.map((s) => ({
      id: s.id,
      label: s.isDraft ? "新会话" : s.title,
      subtitle: s.branch || s.updatedLabel,
      icon: s.isDraft ? (
        <span className="topbar-crumb-dot-draft" aria-hidden="true" />
      ) : s.status === "approval" || s.status === "question" ? (
        <span className="status-dot dot-approval" aria-hidden="true" />
      ) : s.status === "running" ? (
        <span className="status-dot dot-working" aria-hidden="true" />
      ) : (
        <MessageSquare size={12} />
      ),
      badge: s.isDraft
        ? "草稿"
        : s.roleName ||
          (s.roleId
            ? formatWorkRoleLabel(s.roleId, snapshot.rolesByNode?.[s.hostId])
            : undefined) ||
          s.updatedLabel ||
          undefined,
      selected:
        s.id === activeSession?.id ||
        (isActiveSubagent && s.id === subagentParentSession?.id),
    }));
  }, [
    activeSession?.id,
    isActiveSubagent,
    projectWorksAndSessions.independentSessions,
    projectWorksAndSessions.workSessions,
    resolvedWork,
    snapshot.rolesByNode,
    subagentParentSession?.id,
  ]);

  const sidebarKey =
    getCommandPrimaryBinding(commands, "view.toggle-sidebar", isMac, "mod+b") ??
    "";
  const overviewKey =
    getCommandPrimaryBinding(commands, "work.open-ledger", isMac, "g m") ??
    getCommandPrimaryBinding(commands, "chord.work", isMac, "g m") ??
    "g m";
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
  const quickSummonKey =
    getCommandPrimaryBinding(
      commands,
      QUICK_SUMMON_COMMAND_ID,
      isMac,
      "mod+j",
    ) ?? "";

  const handleSelectAttention = (item: UnifiedAttentionItem) => {
    setAttentionOpen(false);
    if (item.source === "work" && item.workId && onSelectAttentionWork) {
      onSelectAttentionWork(item.workId, item.hostId);
      return;
    }
    if (item.sessionId) {
      onSelectAttentionSession(item.sessionId);
    } else if (item.workId && onSelectAttentionWork) {
      onSelectAttentionWork(item.workId, item.hostId);
    }
  };

  const headerCounts =
    pendingCount > 0 && runningCount > 0
      ? `待处理 ${pendingCount} · 运行中 ${runningCount}`
      : pendingCount > 0
        ? `待处理 ${pendingCount}`
        : `运行中 ${runningCount}`;

  const isSessionMode = effectiveMode === "session";
  const isWorkItemMode = effectiveMode === "work_item";
  const isLedgerMode = effectiveMode === "work_ledger";
  const showFullPath = isSessionMode || isWorkItemMode || isLedgerScoped;

  const badgeLabel = (item: UnifiedAttentionItem): string => {
    if (item.kind === "work_conflict") return "方案分歧";
    if (item.kind === "work_review") return "待确认";
    if (item.kind === "question") return "待回复";
    if (item.kind === "elicitation") return "待补充";
    return "待审批";
  };

  const workDisplayTitle = resolvedWork?.title ?? activeWorkTitle ?? "";
  const subagentRoleLabel = activeSession
    ? activeSession.roleName ||
      activeSession.roleId ||
      getSubagentDisplayTitle(activeSession)
    : "";

  return (
    <header className="topbar" data-testid="topbar">
      <div className="topbar-left">
        <button
          type="button"
          className={`icon-btn topbar-sidebar-toggle ${sidebarOpen ? "active" : ""}`}
          onClick={onToggleSidebar}
          aria-label="切换左侧栏"
          title={`切换左侧栏 (${sidebarKey})`}
        >
          <PanelLeft size={15} />
        </button>

        <nav
          className="topbar-breadcrumb"
          aria-label="全局位置路径"
          data-testid="topbar-breadcrumb"
        >
          {/* Level 1: Overview Root [🧭] */}
          <button
            type="button"
            className={`topbar-crumb-btn topbar-crumb-overview${isLedgerMode && !isLedgerScoped ? " is-current" : ""}${showFullPath ? " is-icon-only" : ""}`}
            onClick={handleGoOverview}
            aria-label="全局总览"
            title={`返回全局总览 (${overviewKey})`}
            aria-current={isLedgerMode && !isLedgerScoped ? "page" : undefined}
            data-testid="topbar-crumb-overview"
          >
            <Compass size={14} className="topbar-crumb-icon" aria-hidden="true" />
            {!showFullPath && (
              <span className="topbar-crumb-text">全局总览</span>
            )}
          </button>

          {/* ›₁ Host Switcher */}
          {(showFullPath || visibleHosts.length > 1) && (
            <button
              ref={hostSepRef}
              type="button"
              className={`topbar-crumb-sep-btn${openPicker === "host" ? " is-open" : ""}`}
              aria-label="切换机器节点"
              aria-haspopup="listbox"
              aria-expanded={openPicker === "host"}
              title="切换机器节点"
              data-testid="topbar-crumb-sep-host"
              onClick={() => togglePicker("host")}
            >
              <ChevronRight
                size={12}
                className="topbar-crumb-sep-icon"
                aria-hidden="true"
              />
            </button>
          )}

          {/* Level 2: Host [💻 | 🖥 hostName] */}
          {showFullPath && effectiveHost && (
            <>
              <button
                type="button"
                className={`topbar-crumb-btn topbar-crumb-host${isSingleMachineHealthy ? " is-icon-only" : ""}`}
                onClick={() => handleFocusHost(effectiveHost.id)}
                aria-label={`机器 ${effectiveHost.name}`}
                title={
                  effectiveHost.status !== "online"
                    ? `${effectiveHost.name} · ${formatHostStatusShort(effectiveHost.status)}`
                    : effectiveHost.name
                }
                data-testid="topbar-crumb-host"
              >
                {effectiveHost.isLocal ? (
                  <Laptop
                    size={13}
                    className="topbar-crumb-icon"
                    aria-hidden="true"
                  />
                ) : (
                  <Server
                    size={13}
                    className="topbar-crumb-icon"
                    aria-hidden="true"
                  />
                )}
                {!isSingleMachineHealthy && (
                  <>
                    {effectiveHost.status !== "online" && (
                      <span
                        className={`status-dot ${hostStatusDotClass(effectiveHost.status)}`}
                        aria-hidden="true"
                      />
                    )}
                    <span className="topbar-crumb-text">
                      {effectiveHost.name}
                    </span>
                  </>
                )}
              </button>

              {/* ›₂ Project Switcher */}
              <button
                ref={projectSepRef}
                type="button"
                className={`topbar-crumb-sep-btn${openPicker === "project" ? " is-open" : ""}`}
                aria-label="切换项目工作区"
                aria-haspopup="listbox"
                aria-expanded={openPicker === "project"}
                title="切换项目工作区"
                data-testid="topbar-crumb-sep-project"
                onClick={() => togglePicker("project")}
              >
                <ChevronRight
                  size={12}
                  className="topbar-crumb-sep-icon"
                  aria-hidden="true"
                />
              </button>
            </>
          )}

          {/* Level 3: Project [metis] */}
          {showFullPath && effectiveHost && effectiveProject && (
            <>
              <button
                type="button"
                className={`topbar-crumb-btn topbar-crumb-project${isLedgerScoped ? " is-current" : ""}`}
                onClick={() =>
                  handleFocusProject(effectiveProject, effectiveHost.id)
                }
                title={matchedRegisteredProject?.cwd || effectiveProject}
                aria-current={isLedgerScoped ? "page" : undefined}
                data-testid="topbar-crumb-project"
              >
                <span className="topbar-crumb-text">{effectiveProject}</span>
              </button>

              {(isWorkItemMode || isSessionMode) && (
                <button
                  ref={workSepRef}
                  type="button"
                  className={`topbar-crumb-sep-btn${openPicker === "work" ? " is-open" : ""}`}
                  aria-label="切换事项或独立对话"
                  aria-haspopup="listbox"
                  aria-expanded={openPicker === "work"}
                  title="切换事项或独立对话"
                  data-testid="topbar-crumb-sep-work"
                  onClick={() => togglePicker("work")}
                >
                  <ChevronRight
                    size={12}
                    className="topbar-crumb-sep-icon"
                    aria-hidden="true"
                  />
                </button>
              )}
            </>
          )}

          {/* Level 4: Work or 独立对话 */}
          {isWorkItemMode && workDisplayTitle && (
            <>
              <button
                type="button"
                className="topbar-crumb-btn topbar-crumb-work is-current"
                aria-current="page"
                title={workDisplayTitle}
                data-testid="topbar-crumb-work"
                onClick={() => {
                  if (resolvedWork) {
                    handleNavigateWork(resolvedWork.id, effectiveHost?.id);
                  }
                }}
              >
                {resolvedWork && (
                  <WorkStatusMark
                    status={resolvedWork.status}
                    size={12}
                    decorative
                    className="topbar-crumb-icon"
                  />
                )}
                <span className="topbar-crumb-text">{workDisplayTitle}</span>
              </button>
              {resolvedWork && (
                <button
                  ref={sessionSepRef}
                  type="button"
                  className={`topbar-crumb-sep-btn${openPicker === "session" ? " is-open" : ""}`}
                  aria-label="切换该事项下的对话"
                  aria-haspopup="listbox"
                  aria-expanded={openPicker === "session"}
                  title="切换该事项下的对话"
                  data-testid="topbar-crumb-sep-session"
                  onClick={() => togglePicker("session")}
                >
                  <ChevronRight
                    size={12}
                    className="topbar-crumb-sep-icon"
                    aria-hidden="true"
                  />
                </button>
              )}
            </>
          )}

          {isSessionMode && activeSession && (
            <>
              {resolvedWork ? (
                <span className="topbar-crumb-work-wrap">
                  <button
                    type="button"
                    className="topbar-crumb-btn topbar-crumb-work"
                    title={`打开事项：${resolvedWork.title}`}
                    data-testid="topbar-crumb-work"
                    onClick={() =>
                      handleNavigateWork(resolvedWork.id, effectiveHost?.id)
                    }
                  >
                    <WorkStatusMark
                      status={resolvedWork.status}
                      size={12}
                      decorative
                      className="topbar-crumb-icon"
                    />
                    <span className="topbar-crumb-text">
                      {resolvedWork.title}
                    </span>
                  </button>
                  {activeSession.isDraft && activeSession.pendingWorkId && (
                    <button
                      type="button"
                      className="topbar-crumb-detach"
                      aria-label="解绑事项"
                      title="解绑事项，转为独立对话草稿"
                      data-testid="topbar-crumb-detach-work"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleDetachDraft();
                      }}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  )}
                </span>
              ) : (
                <button
                  type="button"
                  className="topbar-crumb-btn topbar-crumb-work topbar-crumb-independent"
                  title="独立对话（未关联事项）"
                  data-testid="topbar-crumb-work"
                  onClick={handleJumpIndependent}
                >
                  <span className="topbar-crumb-text">独立对话</span>
                </button>
              )}

              {/* ›₄ Session Switcher */}
              <button
                ref={sessionSepRef}
                type="button"
                className={`topbar-crumb-sep-btn${openPicker === "session" ? " is-open" : ""}`}
                aria-label="切换同级对话"
                aria-haspopup="listbox"
                aria-expanded={openPicker === "session"}
                title="切换同级对话"
                data-testid="topbar-crumb-sep-session"
                onClick={() => togglePicker("session")}
              >
                <ChevronRight
                  size={12}
                  className="topbar-crumb-sep-icon"
                  aria-hidden="true"
                />
              </button>

              {/* Level 5: Session (with inline rename or subagent role suffix) */}
              {isRenamingActiveSession ? (
                <input
                  ref={renameInputRef}
                  type="text"
                  className="topbar-crumb-rename-input"
                  aria-label="重命名当前会话"
                  data-testid="topbar-crumb-rename-input"
                  value={renameDraft}
                  onChange={(e) => setRenameDraft(e.target.value)}
                  onCompositionStart={() => {
                    renameComposingRef.current = true;
                  }}
                  onCompositionEnd={() => {
                    renameComposingRef.current = false;
                  }}
                  onBlur={commitInlineRename}
                  onKeyDown={(e) => {
                    e.stopPropagation();
                    if (
                      e.nativeEvent.isComposing ||
                      e.keyCode === 229 ||
                      renameComposingRef.current
                    ) {
                      return;
                    }
                    if (e.key === "Enter") {
                      e.preventDefault();
                      commitInlineRename();
                    } else if (e.key === "Escape") {
                      e.preventDefault();
                      renameCancelledRef.current = true;
                      setRenamingSessionId(null);
                    }
                  }}
                />
              ) : isActiveSubagent ? (
                <span className="topbar-crumb-session-group">
                  {subagentParentSession ? (
                    <button
                      type="button"
                      className="topbar-crumb-btn topbar-crumb-session"
                      title={`返回父会话：${subagentParentSession.title}`}
                      data-testid="topbar-crumb-session"
                      onClick={() =>
                        handleNavigateSession(subagentParentSession.id)
                      }
                    >
                      <span className="topbar-crumb-text">
                        {subagentParentSession.title}
                      </span>
                    </button>
                  ) : null}
                  <span
                    className="topbar-crumb-subagent"
                    title={subagentRoleLabel}
                    data-testid="topbar-crumb-subagent"
                  >
                    <span className="topbar-crumb-subagent-arrow" aria-hidden="true">
                      ↳
                    </span>
                    <span className="topbar-crumb-text">
                      {subagentRoleLabel}
                    </span>
                  </span>
                </span>
              ) : activeSession.isDraft ? (
                <span
                  className="topbar-crumb-btn topbar-crumb-session is-current is-draft"
                  data-testid="topbar-crumb-session"
                  title="新会话（草稿）"
                >
                  <span className="topbar-crumb-text">新会话</span>
                  <span className="topbar-crumb-draft-badge">草稿</span>
                </span>
              ) : canInlineRenameSession ? (
                <button
                  type="button"
                  className="topbar-crumb-btn topbar-crumb-session is-current is-renamable"
                  aria-current="page"
                  title={`${activeSession.title}（点击重命名）`}
                  data-testid="topbar-crumb-session"
                  onClick={() => {
                    setRenameDraft(activeSession.title);
                    setRenamingSessionId(activeSession.id);
                  }}
                >
                  <span className="topbar-crumb-text">
                    {activeSession.title}
                  </span>
                </button>
              ) : (
                <span
                  className="topbar-crumb-btn topbar-crumb-session is-current"
                  aria-current="page"
                  title={activeSession.title}
                  data-testid="topbar-crumb-session"
                >
                  <span className="topbar-crumb-text">
                    {activeSession.title}
                  </span>
                </span>
              )}
            </>
          )}
        </nav>

        {/* Searchable sibling pickers anchored to each › button */}
        <SearchablePickerPopover
          open={openPicker === "host"}
          onClose={closePicker}
          anchorRef={hostSepRef}
          returnFocusRef={hostSepRef}
          items={hostPickerItems}
          ariaLabel="切换机器节点"
          searchPlaceholder="搜索节点…"
          emptyText="无可用节点"
          testId="topbar-picker-host"
          onSelect={(item) => handleFocusHost(item.id)}
          footer={
            onOpenSettings ? (
              <button
                type="button"
                className="topbar-picker-footer-btn"
                onClick={() => {
                  closePicker();
                  onOpenSettings("hosts");
                }}
              >
                <Settings size={12} aria-hidden="true" />
                <span>节点设置…</span>
              </button>
            ) : undefined
          }
        />

        <SearchablePickerPopover
          open={openPicker === "project"}
          onClose={closePicker}
          anchorRef={projectSepRef}
          returnFocusRef={projectSepRef}
          items={projectPickerItems}
          ariaLabel="切换项目工作区"
          searchPlaceholder="搜索已注册工作区…"
          emptyText="暂无已注册工作区"
          testId="topbar-picker-project"
          onSelect={(item) => {
            if (effectiveHost) {
              handleFocusProject(item.id, effectiveHost.id);
            }
          }}
          footer={
            effectiveHost ? (
              <button
                type="button"
                className="topbar-picker-footer-btn"
                onClick={() => handleAddWorkspace(effectiveHost.id)}
              >
                <FolderPlus size={12} aria-hidden="true" />
                <span>添加工作区…</span>
              </button>
            ) : undefined
          }
        />

        <SearchablePickerPopover
          open={openPicker === "work"}
          onClose={closePicker}
          anchorRef={workSepRef}
          returnFocusRef={workSepRef}
          items={workPickerItems}
          searchable={workPickerItems.length > 5}
          ariaLabel="切换事项或独立对话"
          searchPlaceholder="搜索事项或对话…"
          emptyText="暂无事项"
          testId="topbar-picker-work"
          onSelect={(item) => {
            if (item.id === "__independent__") {
              handleJumpIndependent();
              return;
            }
            handleNavigateWork(item.id as WorkId, effectiveHost?.id);
          }}
          footer={
            onQuickNewWork || onOpenQuickSummon ? (
              <button
                type="button"
                className="topbar-picker-footer-btn"
                onClick={() => {
                  closePicker();
                  if (onQuickNewWork) onQuickNewWork();
                  else onOpenQuickSummon?.();
                }}
              >
                <Plus size={12} aria-hidden="true" />
                <span>新建事项</span>
              </button>
            ) : undefined
          }
        />

        <SearchablePickerPopover
          open={openPicker === "session"}
          onClose={closePicker}
          anchorRef={sessionSepRef}
          returnFocusRef={sessionSepRef}
          items={sessionPickerItems}
          searchable={sessionPickerItems.length > 5}
          ariaLabel="切换同级对话"
          searchPlaceholder="搜索对话…"
          emptyText="暂无对话"
          testId="topbar-picker-session"
          onSelect={(item) => handleNavigateSession(item.id)}
          footer={
            effectiveHost && (resolvedWork || effectiveProject) ? (
              <button
                type="button"
                className="topbar-picker-footer-btn"
                onClick={() => {
                  closePicker();
                  if (resolvedWork) {
                    handleCreateBoundWorkSession(resolvedWork, effectiveHost.id);
                  } else if (effectiveProject) {
                    handleCreateProjectSession(
                      effectiveHost.id,
                      effectiveProject,
                    );
                  }
                }}
              >
                <Plus size={12} aria-hidden="true" />
                <span>{resolvedWork ? "新建对话" : "新建独立对话"}</span>
              </button>
            ) : undefined
          }
        />
      </div>

      <div className="topbar-center">
        <button
          type="button"
          className="cmdk-trigger"
          onClick={onOpenCommandPalette}
          aria-label="全局命令与搜索"
          title={`搜索或命令 (${cmdkKey})`}
        >
          <span className="cmdk-trigger-label">
            <Search size={13} aria-hidden="true" />
            <span className="cmdk-trigger-text">搜索或命令…</span>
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
              onClick={() => {
                setOpenPicker(null);
                setAttentionOpen((v) => !v);
              }}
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
              onClick={() => {
                setOpenPicker(null);
                setAttentionOpen((v) => !v);
              }}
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

        {onOpenQuickSummon && (
          <button
            type="button"
            className={`metis-summon-orb tone-${orbTone} ${
              quickSummonOpen ? "active" : ""
            }`}
            aria-pressed={quickSummonOpen}
            aria-label={quickSummonOpen ? "收起随手唤起" : "随手唤起 Metis"}
            title={
              quickSummonKey ? `随手唤起 (${quickSummonKey})` : "随手唤起"
            }
            onClick={onOpenQuickSummon}
            data-testid="topbar-metis-orb"
            data-orb-tone={orbTone}
          >
            <span className={`metis-orb-dot tone-${orbTone}`} aria-hidden="true" />
            <Sparkles size={12} className="metis-orb-icon" aria-hidden="true" />
            <span className="metis-orb-label">Metis</span>
          </button>
        )}
      </div>
    </header>
  );
}
