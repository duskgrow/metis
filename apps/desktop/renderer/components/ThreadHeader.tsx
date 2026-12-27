import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Archive,
  ArrowLeft,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  CornerUpRight,
  Download,
  FileDiff,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitFork,
  Layers,
  Link2,
  MoreHorizontal,
  RotateCcw,
  Server,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { formatMetisRoleLabel } from "@metis/protocol/roles";
import { useMetisBridge } from "../bridge/context";
import { isAcpSessionId } from "../bridge/electron-acp";
import { computeRootWorkspaceSessionStats } from "../bridge/session-tree";
import {
  normalizeWorkspacePath,
  openLocalDirectory,
  pathBaseName,
  sameWorkspacePath,
  workspaceGitKey,
} from "../bridge/path-utils";
import { writeClipboardText } from "../bridge/snapshot-utils";
import {
  formatHostStatusFull,
  hostStatusDotClass,
  isHostConnecting,
} from "./host-status-utils";
import type {
  DraftGitConfig,
  HostNode,
  ReadingDensity,
  SessionItem,
  WorkId,
  WorkRecordDto,
  WorkStatus,
  WorkspaceGitStatus,
  WorkspaceGitWorktreeEntry,
} from "../bridge/types";
import { useRegisterOverlay } from "../keyboard/context";
import { isAcpSession, isSessionCwdMissing } from "./ArchiveView";
import { BranchPickerPopover } from "./BranchPickerPopover";
import { resolveForkParentSessionId } from "./fork-rewind-utils";
import type { SettingsTab } from "./SettingsModal";
import {
  WorktreePickerPopover,
  findWorktreesForSession,
  resolveSessionMainRepoRoot,
  type SwitchableWorkspaceOption,
} from "./WorktreePickerPopover";
import { WorktreeRemoveConfirmModal } from "./WorktreeRemoveConfirmModal";
import { WorkStatusMark } from "./WorkStatusMark";
import { WORK_STATUS_LABEL } from "./work-view-utils";

interface ThreadHeaderProps {
  session: SessionItem;
  hosts?: readonly HostNode[];
  gitStatus?: WorkspaceGitStatus;
  sidebarOpen: boolean;
  diffPanelOpen?: boolean;
  artifactsPanelOpen?: boolean;
  workspaceHighlightNonce?: number;
  density: ReadingDensity;
  onChangeDensity: (d: ReadingDensity) => void;
  onRenameSession: (id: string, title: string) => void;
  onSelectSession?: (id: string) => void;
  onArchiveToggle: (id: string) => void;
  onRestoreSession?: (id: string) => void;
  isArchivedCwdMissing?: boolean;
  onContinueInMainRepo?: (session: SessionItem) => void;
  onRequestDeleteSession?: (session: SessionItem) => void;
  onExportMarkdown?: (id: string) => void;
  onOpenDiff?: () => void;
  onOpenArtifacts?: () => void;
  onBrowseDirectory?: (dir: string) => void;
  onOpenSettings?: (tab?: SettingsTab) => void;
  onSwitchWorkspace?: (hostId: string, project: string) => void;
  onCreateSessionInWorktree?: (
    hostId: string,
    project: string,
    config: DraftGitConfig,
  ) => void;
  onChangeDraftGit?: (config: DraftGitConfig) => void;
  onPickProjectFolder?: (hostId: string) => void;
  onRefreshGit?: (opts?: {
    mode?: "head" | "full";
    includeBranches?: boolean;
    cwd?: string;
  }) => Promise<WorkspaceGitStatus | null> | void;
  onCheckoutBranch?: (req: {
    branch: string;
    create?: boolean;
    baseRef?: string;
    cwd?: string;
  }) => Promise<{ ok: boolean; error?: string; code?: string }>;
  onAcknowledgeBranchDrift?: () => void;
  linkedWork?: WorkRecordDto | null;
  onOpenWorkHome?: (workId: WorkId) => void;
  onOpenBridge?: () => void;
  onFocusProjectInGraph?: (projectKey: string) => void;
  availableWorks?: readonly WorkRecordDto[];
  onBindToWork?: (workId: WorkId) => void | Promise<void>;
  onUnbindFromWork?: () => void | Promise<void>;
}

type HeaderPopover =
  | "worktree"
  | "branch"
  | "plain-ws"
  | "work-bind"
  | "siblings"
  | "menu"
  | null;

export function ThreadHeader({
  session,
  hosts = [],
  gitStatus,
  sidebarOpen,
  diffPanelOpen = false,
  artifactsPanelOpen = false,
  workspaceHighlightNonce = 0,
  density,
  onChangeDensity,
  onRenameSession,
  onSelectSession,
  onArchiveToggle,
  onRestoreSession,
  isArchivedCwdMissing,
  onContinueInMainRepo,
  onRequestDeleteSession,
  onExportMarkdown,
  onOpenDiff,
  onOpenArtifacts,
  onBrowseDirectory,
  onOpenSettings,
  onSwitchWorkspace,
  onCreateSessionInWorktree,
  onChangeDraftGit,
  onPickProjectFolder,
  onRefreshGit,
  onCheckoutBranch,
  onAcknowledgeBranchDrift,
  linkedWork = null,
  onOpenWorkHome,
  onOpenBridge,
  onFocusProjectInGraph,
  availableWorks,
  onBindToWork,
  onUnbindFromWork,
}: ThreadHeaderProps) {
  const { bridge, snapshot } = useMetisBridge();
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const [openPicker, setOpenPicker] = useState<HeaderPopover>(null);
  const [workBindBusy, setWorkBindBusy] = useState(false);
  const [copiedPath, setCopiedPath] = useState(false);
  const [wsPulsing, setWsPulsing] = useState(false);
  const [loadingWorktrees, setLoadingWorktrees] = useState(false);
  const [removeTargetWt, setRemoveTargetWt] =
    useState<WorkspaceGitWorktreeEntry | null>(null);
  const [worktreeNotice, setWorktreeNotice] = useState<{
    readonly id: number;
    readonly message: string;
    readonly tone?: "info" | "warn";
  } | null>(null);
  const [exported, setExported] = useState(false);

  useRegisterOverlay(openPicker !== null);

  const menuRef = useRef<HTMLDivElement | null>(null);
  const plainWsRef = useRef<HTMLDivElement | null>(null);
  const workBindRef = useRef<HTMLDivElement | null>(null);
  const siblingsRef = useRef<HTMLDivElement | null>(null);
  const wtTriggerRef = useRef<HTMLButtonElement | null>(null);
  const branchTriggerRef = useRef<HTMLButtonElement | null>(null);
  const wtReqSeqRef = useRef(0);
  const noticeSeqRef = useRef(0);
  const exportTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const pulseTimerRef = useRef<number | null>(null);
  const noticeTimerRef = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (exportTimerRef.current !== null)
        window.clearTimeout(exportTimerRef.current);
      if (copyTimerRef.current !== null)
        window.clearTimeout(copyTimerRef.current);
      if (pulseTimerRef.current !== null)
        window.clearTimeout(pulseTimerRef.current);
      if (noticeTimerRef.current !== null)
        window.clearTimeout(noticeTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    setEditingTitle(false);
    setOpenPicker(null);
    setCopiedPath(false);
    setRemoveTargetWt(null);
  }, [session.id, session.cwd]);

  useEffect(() => {
    if (!worktreeNotice) return;
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    const id = worktreeNotice.id;
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null;
      setWorktreeNotice((cur) => (cur && cur.id === id ? null : cur));
    }, 7000);
    return () => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
        noticeTimerRef.current = null;
      }
    };
  }, [worktreeNotice]);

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
    if (
      openPicker !== "menu" &&
      openPicker !== "plain-ws" &&
      openPicker !== "work-bind" &&
      openPicker !== "siblings"
    ) {
      return;
    }
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        openPicker === "menu" &&
        menuRef.current &&
        !menuRef.current.contains(target)
      ) {
        setOpenPicker(null);
      } else if (
        openPicker === "plain-ws" &&
        plainWsRef.current &&
        !plainWsRef.current.contains(target)
      ) {
        setOpenPicker(null);
      } else if (
        openPicker === "work-bind" &&
        workBindRef.current &&
        !workBindRef.current.contains(target)
      ) {
        setOpenPicker(null);
      } else if (
        openPicker === "siblings" &&
        siblingsRef.current &&
        !siblingsRef.current.contains(target)
      ) {
        setOpenPicker(null);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setOpenPicker(null);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [openPicker]);

  const isDraft = Boolean(session.isDraft);
  const isArchived = Boolean(!isDraft && session.archived);
  const isSubagent = session.origin === "subagent";
  const bindableWorks = useMemo(() => {
    const rank: Readonly<Record<WorkStatus, number>> = {
      active: 0,
      review: 1,
      ready: 2,
      blocked: 3,
      shaping: 4,
      done: 5,
      superseded: 6,
      composted: 7,
    };
    return (availableWorks ?? [])
      .filter((w) => w.status !== "superseded" && w.status !== "composted")
      .sort(
        (a, b) =>
          (rank[a.status] ?? 9) - (rank[b.status] ?? 9) ||
          b.priorityScore - a.priorityScore,
      );
  }, [availableWorks]);
  const handleSelectBindWork = useCallback(
    async (workId: WorkId) => {
      if (!onBindToWork || workBindBusy) return;
      setWorkBindBusy(true);
      try {
        await onBindToWork(workId);
        setOpenPicker(null);
      } finally {
        setWorkBindBusy(false);
      }
    },
    [onBindToWork, workBindBusy],
  );
  const handleUnbindWork = useCallback(async () => {
    if (!onUnbindFromWork || workBindBusy) return;
    setWorkBindBusy(true);
    try {
      await onUnbindFromWork();
    } finally {
      setWorkBindBusy(false);
    }
  }, [onUnbindFromWork, workBindBusy]);
  const isSubagentContinuable =
    isSubagent && session.subagentMode === "continuable";
  const parentSession = useMemo(
    () =>
      isSubagent && session.parentSessionId
        ? (snapshot?.sessions.find((s) => s.id === session.parentSessionId) ??
          null)
        : null,
    [isSubagent, session.parentSessionId, snapshot?.sessions],
  );
  const forkParentSessionId = useMemo(
    () => resolveForkParentSessionId(session),
    [session],
  );
  const forkParentSession = useMemo(
    () =>
      forkParentSessionId
        ? (snapshot?.sessions.find((s) => s.id === forkParentSessionId) ?? null)
        : null,
    [forkParentSessionId, snapshot?.sessions],
  );
  const isGitRepo = gitStatus
    ? gitStatus.isGitRepo
    : Boolean(session.branch?.trim());
  const isWorktree = Boolean(session.isWorktree || gitStatus?.isWorktree);
  const draftMode = session.draftGit?.mode ?? "local";

  useEffect(() => {
    if (!isArchived && !isSubagent) return;
    setEditingTitle(false);
  }, [isArchived, isSubagent]);

  const toggleHeaderPicker = useCallback((next: "worktree" | "branch") => {
    setOpenPicker((cur) => (cur === next ? null : next));
  }, []);

  // Listen to global keyboard command events (Mod+Shift+W / Mod+Shift+B)
  useEffect(() => {
    const onOpenGitPicker = (e: Event) => {
      if (!isGitRepo || isSubagent) return;
      const detail = (
        e as CustomEvent<{
          target?: "worktree" | "branch";
        }>
      ).detail;
      if (detail?.target === "branch") {
        toggleHeaderPicker("branch");
      } else if (detail?.target === "worktree") {
        toggleHeaderPicker("worktree");
      }
    };
    window.addEventListener("metis:git-picker-open", onOpenGitPicker);
    return () => {
      window.removeEventListener("metis:git-picker-open", onOpenGitPicker);
    };
  }, [isGitRepo, isSubagent, toggleHeaderPicker]);

  const worktreesResult = useMemo(
    () =>
      findWorktreesForSession(snapshot?.worktreesByRepo, session, gitStatus),
    [snapshot?.worktreesByRepo, session, gitStatus],
  );

  const mainRepoRoot = useMemo(
    () => resolveSessionMainRepoRoot(session, gitStatus, worktreesResult),
    [session, gitStatus, worktreesResult],
  );

  // Target git status for BranchPicker (when Draft targets an existing worktree,
  // never inherit main repo's branch, dirtyCount, or branch.current flags)
  const effectiveGitStatus = useMemo<WorkspaceGitStatus | undefined>(() => {
    if (
      isDraft &&
      draftMode === "existing-worktree" &&
      session.draftGit?.worktreePath
    ) {
      const wtPath = session.draftGit.worktreePath;
      const wtStatus =
        snapshot?.gitStatusByCwd[workspaceGitKey(session.hostId, wtPath)];
      const wtEntry = worktreesResult?.worktrees.find((w) =>
        sameWorkspacePath(w.path, wtPath),
      );
      const wtDetached = wtStatus?.detached ?? wtEntry?.detached ?? false;
      const wtBranch = wtDetached
        ? wtStatus?.branch?.trim() || wtEntry?.branch?.trim() || ""
        : wtStatus?.branch?.trim() ||
          session.draftGit.worktreeBranch?.trim() ||
          wtEntry?.branch?.trim() ||
          "";
      const rawBranches = wtStatus?.branches?.length
        ? wtStatus.branches
        : gitStatus?.branches;
      const sanitizedBranches = rawBranches?.map((b) => ({
        ...b,
        current:
          !wtDetached && Boolean(wtBranch) && b.name.trim() === wtBranch,
      }));
      const wtDirtyCount = wtStatus?.dirtyCount ?? wtEntry?.dirtyCount;
      if (wtStatus) {
        return {
          ...wtStatus,
          branch: wtBranch,
          detached: wtDetached,
          dirtyCount: wtDirtyCount,
          ...(sanitizedBranches ? { branches: sanitizedBranches } : {}),
        };
      }
      return {
        cwd: wtPath,
        pathExists: wtEntry?.pathExists ?? true,
        isGitRepo: true,
        repoRoot: wtPath,
        mainRepoRoot:
          mainRepoRoot || gitStatus?.mainRepoRoot || gitStatus?.repoRoot,
        commonDir: gitStatus?.commonDir,
        isWorktree: true,
        branch: wtBranch,
        detached: wtDetached,
        headSha: wtEntry?.headSha,
        dirtyCount: wtDirtyCount,
        ...(sanitizedBranches ? { branches: sanitizedBranches } : {}),
        refreshedAt: wtEntry ? (worktreesResult?.refreshedAt ?? 0) : 0,
      };
    }
    return gitStatus;
  }, [
    isDraft,
    draftMode,
    session.draftGit?.worktreePath,
    session.draftGit?.worktreeBranch,
    session.hostId,
    snapshot?.gitStatusByCwd,
    worktreesResult,
    mainRepoRoot,
    gitStatus,
  ]);

  const branchName = useMemo(() => {
    if (effectiveGitStatus) {
      if (!effectiveGitStatus.isGitRepo) return "";
      const raw = effectiveGitStatus.branch.trim();
      if (effectiveGitStatus.detached) {
        if (raw && raw.startsWith("detached")) return raw;
        const sha = effectiveGitStatus.headSha?.trim();
        return sha ? `detached@${sha.slice(0, 7)}` : raw || "detached";
      }
      return raw;
    }
    return session.branch?.trim() ?? "";
  }, [effectiveGitStatus, session.branch]);

  const mainProjectName = useMemo(() => {
    const rawProject = session.project?.trim() ?? "";
    if (isWorktree && mainRepoRoot) {
      if (!rawProject || (branchName && rawProject === branchName)) {
        const base = pathBaseName(mainRepoRoot);
        if (base) return base;
      }
    }
    return rawProject || pathBaseName(mainRepoRoot) || "工作区";
  }, [session.project, isWorktree, mainRepoRoot, branchName]);

  const cwdPath = session.cwd?.trim() ?? "";
  const hasPath = cwdPath.length > 0;
  const attachedAdditionalDirs = useMemo(
    () =>
      !isDraft &&
      Array.isArray(session.additionalDirectories) &&
      session.additionalDirectories.length > 0
        ? session.additionalDirectories
        : [],
    [isDraft, session.additionalDirectories],
  );
  const extraDirsTooltip = useMemo(
    () =>
      attachedAdditionalDirs.length > 0
        ? `附加参考目录 (${attachedAdditionalDirs.length})：\n${attachedAdditionalDirs.join("\n")}`
        : undefined,
    [attachedAdditionalDirs],
  );
  const canOpenDir = Boolean(!session.isRemote && hasPath);
  const workspaceHostBadge = session.isRemote
    ? session.hostName || "远程"
    : "本机";

  const sessionHost = useMemo(
    () => hosts.find((h) => h.id === session.hostId) ?? null,
    [hosts, session.hostId],
  );
  const isHostOffline = sessionHost?.status === "offline";
  const isSessionBusy =
    session.status === "running" ||
    session.status === "approval" ||
    session.status === "question";
  const branchDrift =
    !isDraft && !isArchived && !isWorktree
      ? (session.branchDrift ?? null)
      : null;

  const isEffectiveWorktree = isDraft
    ? draftMode === "worktree" || draftMode === "existing-worktree"
    : isWorktree;

  const branchPillLabel = useMemo(() => {
    if (isDraft && draftMode === "worktree") {
      const planned = session.draftGit?.branchName?.trim();
      return planned ? `+ ${planned}` : "+ 新分支";
    }
    if (isDraft && draftMode === "existing-worktree") {
      return (
        branchName ||
        session.draftGit?.worktreeBranch?.trim() ||
        pathBaseName(session.draftGit?.worktreePath) ||
        "HEAD"
      );
    }
    return branchName || "HEAD";
  }, [
    isDraft,
    draftMode,
    session.draftGit?.branchName,
    session.draftGit?.worktreeBranch,
    session.draftGit?.worktreePath,
    branchName,
  ]);

  const effectiveDirtyCount = useMemo(() => {
    if (isDraft && draftMode === "worktree") return 0;
    return effectiveGitStatus?.dirtyCount ?? 0;
  }, [isDraft, draftMode, effectiveGitStatus?.dirtyCount]);

  const onlineHosts = useMemo(
    () =>
      hosts.filter((h) => h.status !== "offline" && h.lifecycle !== "hidden"),
    [hosts],
  );

  const switchableWorkspaces = useMemo<readonly SwitchableWorkspaceOption[]>(
    () => {
      const items: SwitchableWorkspaceOption[] = [];
      for (const host of onlineHosts) {
        if (host.workspaceEntries) {
          const primaryCwds = new Set<string>();
          for (const entry of host.workspaceEntries) {
            if (
              entry.isManagedWorktree !== true &&
              entry.isWorktree !== true &&
              entry.cwd
            ) {
              const norm = normalizeWorkspacePath(entry.cwd);
              if (norm) primaryCwds.add(norm);
            }
          }
          const seen = new Set<string>();
          for (const entry of host.workspaceEntries) {
            if (entry.isManagedWorktree === true) continue;
            const mainRoot = entry.mainRepoRoot?.trim();
            if (
              entry.isWorktree === true &&
              mainRoot &&
              primaryCwds.has(normalizeWorkspacePath(mainRoot))
            ) {
              continue;
            }
            if (!entry.project || seen.has(entry.project)) continue;
            seen.add(entry.project);
            items.push({
              hostId: host.id,
              hostName: host.name,
              isLocalHost: host.isLocal,
              project: entry.project,
              cwd: entry.cwd,
              isGitRepo: entry.isGitRepo,
            });
          }
        } else {
          for (const project of host.projects) {
            items.push({
              hostId: host.id,
              hostName: host.name,
              isLocalHost: host.isLocal,
              project,
              cwd: "",
            });
          }
        }
      }
      return items;
    },
    [onlineHosts],
  );

  const folderPickHostId =
    sessionHost && sessionHost.status !== "offline"
      ? sessionHost.id
      : (onlineHosts[0]?.id ?? session.hostId);

  const handleRefreshWorktrees = useCallback(() => {
    if (isHostOffline) return;
    const queryCwd = mainRepoRoot || cwdPath;
    if (!queryCwd) return;
    const seq = ++wtReqSeqRef.current;
    setLoadingWorktrees(true);
    void bridge
      .listWorkspaceWorktrees(session.hostId, queryCwd)
      .finally(() => {
        if (wtReqSeqRef.current === seq) setLoadingWorktrees(false);
      });
  }, [bridge, isHostOffline, mainRepoRoot, cwdPath, session.hostId]);

  const handleRefreshBranches = useCallback(() => {
    if (!onRefreshGit || isHostOffline) return;
    const targetCwd =
      isDraft &&
      draftMode === "existing-worktree" &&
      session.draftGit?.worktreePath
        ? session.draftGit.worktreePath
        : cwdPath;
    if (!targetCwd) return;
    return onRefreshGit({
      mode: "full",
      includeBranches: true,
      cwd: targetCwd,
    });
  }, [
    onRefreshGit,
    isHostOffline,
    isDraft,
    draftMode,
    session.draftGit?.worktreePath,
    cwdPath,
  ]);

  const handleBranchCheckout = useCallback(
    async (req: { branch: string; create?: boolean; baseRef?: string }) => {
      const targetCwd =
        isDraft &&
        draftMode === "existing-worktree" &&
        session.draftGit?.worktreePath
          ? session.draftGit.worktreePath
          : cwdPath;
      if (!targetCwd) {
        return { ok: false, error: "当前会话无有效工作路径" };
      }
      const res = onCheckoutBranch
        ? await onCheckoutBranch({ ...req, cwd: targetCwd })
        : await bridge.checkoutWorkspaceBranch(session.hostId, targetCwd, {
            ...req,
            sessionId: session.id,
          });
      if (
        res.ok &&
        isDraft &&
        draftMode === "existing-worktree" &&
        session.draftGit?.worktreePath &&
        onChangeDraftGit
      ) {
        onChangeDraftGit({
          ...session.draftGit,
          mode: "existing-worktree",
          worktreeBranch: req.branch,
        });
      }
      return res;
    },
    [
      isDraft,
      draftMode,
      session.draftGit,
      session.hostId,
      session.id,
      cwdPath,
      onCheckoutBranch,
      bridge,
      onChangeDraftGit,
    ],
  );

  const handleSelectDraftGit = useCallback(
    (config: DraftGitConfig) => {
      if (onChangeDraftGit) {
        onChangeDraftGit(config);
      } else {
        bridge.setDraftGitConfig(config);
      }
    },
    [onChangeDraftGit, bridge],
  );

  const handleCreateSessionInWorktree = useCallback(
    (hostId: string, project: string, config: DraftGitConfig) => {
      if (onCreateSessionInWorktree) {
        onCreateSessionInWorktree(hostId, project, config);
      } else {
        void bridge.createSession(hostId, project, config);
      }
    },
    [onCreateSessionInWorktree, bridge],
  );

  const handleReuseWorktreeForBranch = useCallback(
    (wt: WorkspaceGitWorktreeEntry) => {
      const cfg: DraftGitConfig = {
        mode: "existing-worktree",
        worktreePath: wt.path,
        ...(wt.branch ? { worktreeBranch: wt.branch } : {}),
        isManagedWorktree: wt.isManaged,
      };
      if (isDraft) {
        handleSelectDraftGit(cfg);
      } else {
        handleCreateSessionInWorktree(session.hostId, mainProjectName, cfg);
      }
    },
    [
      isDraft,
      handleSelectDraftGit,
      handleCreateSessionInWorktree,
      session.hostId,
      mainProjectName,
    ],
  );

  const handleSelectDraftBaseBranch = useCallback(
    (branch: string) => {
      handleSelectDraftGit({
        mode: "worktree",
        baseBranch: branch,
        ...(session.draftGit?.branchName
          ? { branchName: session.draftGit.branchName }
          : {}),
      });
    },
    [handleSelectDraftGit, session.draftGit?.branchName],
  );

  const handleSelectDraftNewBranch = useCallback(
    (branch: string) => {
      const base =
        session.draftGit?.baseBranch?.trim() ||
        (!gitStatus?.detached && gitStatus?.branch?.trim()
          ? gitStatus.branch.trim()
          : undefined);
      handleSelectDraftGit({
        mode: "worktree",
        ...(base ? { baseBranch: base } : {}),
        branchName: branch,
      });
    },
    [
      handleSelectDraftGit,
      session.draftGit?.baseBranch,
      gitStatus?.detached,
      gitStatus?.branch,
    ],
  );

  const diffStatText = session.diffStat?.trim() ?? "";
  const diffMatch = diffStatText
    ? /^(\+\d+)\s+(-\d+)$/.exec(diffStatText)
    : null;
  const artifactCount =
    session.artifactCount ?? session.artifacts?.length ?? 0;
  const remoteStatusClass =
    sessionHost?.status === "offline"
      ? "offline"
      : sessionHost?.status === "degraded"
        ? "degraded"
        : isHostConnecting(sessionHost?.status)
          ? "connecting"
          : "";

  const startRename = () => {
    if (isDraft || isArchived) return;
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
    setOpenPicker(null);
  };

  const handleCopyPath = useCallback(async (targetPath: string) => {
    const trimmed = targetPath.trim();
    if (!trimmed) return;
    await writeClipboardText(trimmed);
    setCopiedPath(true);
    if (copyTimerRef.current !== null)
      window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedPath(false);
      copyTimerRef.current = null;
    }, 1500);
  }, []);

  const handleOpenDir = useCallback(
    (targetPath: string) => {
      if (session.isRemote || !targetPath.trim()) return;
      void openLocalDirectory(targetPath);
    },
    [session.isRemote],
  );

  const resolvedRemoveTargetWt = useMemo(() => {
    if (!removeTargetWt) return null;
    const fresh = worktreesResult?.worktrees?.find(
      (wt) => !wt.isMain && sameWorkspacePath(wt.path, removeTargetWt.path),
    );
    return fresh ?? removeTargetWt;
  }, [removeTargetWt, worktreesResult?.worktrees]);

  const resolvedRemoveTargetIsManaged = Boolean(
    resolvedRemoveTargetWt
      ? resolvedRemoveTargetWt.isManaged
      : session.isManagedWorktree,
  );

  // Worktree removal modal stats
  const wtSessionStats = useMemo(() => {
    if (!resolvedRemoveTargetWt?.path) {
      return {
        idleCount: 0,
        acpIdleCount: 0,
        busyCount: 0,
        jumpTarget: undefined as SessionItem | undefined,
      };
    }
    const sessionsList = snapshot?.sessions ?? [];
    const stats = computeRootWorkspaceSessionStats(
      sessionsList,
      (s) =>
        s.hostId === session.hostId &&
        Boolean(s.cwd) &&
        sameWorkspacePath(s.cwd, resolvedRemoveTargetWt.path),
    );
    const acpIdleCount = stats.activeIdleSessions.filter(
      (s) => Boolean(s.engineLabel) || isAcpSessionId(s.id),
    ).length;
    const jumpTarget = stats.busySessions.find((s) => s.id !== session.id);
    return {
      idleCount: stats.activeIdleSessions.length,
      acpIdleCount,
      busyCount: stats.busySessions.length,
      jumpTarget,
    };
  }, [
    resolvedRemoveTargetWt?.path,
    snapshot?.sessions,
    session.hostId,
    session.id,
  ]);

  const handleProbeRemoveWorktreeStatus = useCallback(() => {
    if (!resolvedRemoveTargetWt || isHostOffline) return;
    void bridge.listWorkspaceWorktrees(
      session.hostId,
      mainRepoRoot || resolvedRemoveTargetWt.path,
      { includeStatus: true, refresh: true },
    );
  }, [
    bridge,
    session.hostId,
    mainRepoRoot,
    resolvedRemoveTargetWt,
    isHostOffline,
  ]);

  const handleConfirmRemoveWorktree = useCallback(
    async (opts: {
      readonly force: boolean;
      readonly deleteBranch: boolean;
      readonly archiveSessions: boolean;
      readonly allowExternal?: boolean;
    }) => {
      if (!resolvedRemoveTargetWt) {
        return { ok: false, error: "未指定目标 Worktree" };
      }
      const res = await bridge.removeWorkspaceWorktree(
        session.hostId,
        resolvedRemoveTargetWt.path,
        {
          ...(mainRepoRoot ? { cwd: mainRepoRoot } : {}),
          force: opts.force,
          deleteBranch: opts.deleteBranch,
          archiveSessions: opts.archiveSessions,
          allowExternal: opts.allowExternal ?? !resolvedRemoveTargetIsManaged,
        },
      );
      if (res.ok) {
        void bridge.listWorkspaceWorktrees(
          session.hostId,
          mainRepoRoot || resolvedRemoveTargetWt.path,
          { includeStatus: true, refresh: true },
        );
        setRemoveTargetWt(null);
        setOpenPicker(null);
        const keptBranch =
          res.branch?.trim() ||
          resolvedRemoveTargetWt.branch?.trim() ||
          pathBaseName(resolvedRemoveTargetWt.path);
        const verb = resolvedRemoveTargetIsManaged
          ? "已清理 Worktree"
          : "已移除外部 Worktree";
        if (res.branchDeleteError) {
          setWorktreeNotice({
            id: ++noticeSeqRef.current,
            tone: "warn",
            message: keptBranch
              ? `${verb} ${keptBranch}，但本地分支保留：${res.branchDeleteError}`
              : `${verb}，但本地分支未删除：${res.branchDeleteError}`,
          });
        } else {
          setWorktreeNotice({
            id: ++noticeSeqRef.current,
            tone: "info",
            message: keptBranch ? `${verb} ${keptBranch}` : verb,
          });
        }
      }
      return {
        ok: res.ok,
        ...(res.error ? { error: res.error } : {}),
        ...(res.code ? { code: res.code } : {}),
        ...(res.dirtyCount !== undefined ? { dirtyCount: res.dirtyCount } : {}),
      };
    },
    [
      bridge,
      session.hostId,
      resolvedRemoveTargetWt,
      resolvedRemoveTargetIsManaged,
      mainRepoRoot,
    ],
  );

  const concurrentLocalSession = useMemo(() => {
    if (!isDraft || !isGitRepo || draftMode !== "local" || !snapshot?.sessions) {
      return null;
    }
    const targetCwd = normalizeWorkspacePath(session.cwd);
    if (!targetCwd) return null;
    for (const item of snapshot.sessions) {
      if (item.archived || item.isDraft || item.id === session.id) continue;
      if (item.hostId !== session.hostId) continue;
      if (item.isWorktree) continue;
      if (
        item.status !== "running" &&
        item.status !== "approval" &&
        item.status !== "question"
      ) {
        continue;
      }
      const trimmedItemCwd = item.cwd?.trim();
      if (
        trimmedItemCwd &&
        snapshot.gitStatusByCwd?.[workspaceGitKey(item.hostId, trimmedItemCwd)]
          ?.isWorktree
      ) {
        continue;
      }
      if (sameWorkspacePath(item.cwd, targetCwd)) {
        return item;
      }
    }
    return null;
  }, [
    isDraft,
    isGitRepo,
    draftMode,
    snapshot?.sessions,
    snapshot?.gitStatusByCwd,
    session.cwd,
    session.id,
    session.hostId,
  ]);

  const worktreePillTitle = useMemo(() => {
    if (isDraft && draftMode === "worktree") {
      return `${mainProjectName} · 将新建隔离 Worktree`;
    }
    if (isDraft && draftMode === "existing-worktree") {
      return `${mainProjectName} · 复用 Worktree (${session.draftGit?.worktreePath ?? ""})`;
    }
    if (concurrentLocalSession) {
      return `${mainProjectName} · 主仓有运行中会话：${concurrentLocalSession.title}，建议改用 Worktree 隔离`;
    }
    return isWorktree
      ? `${mainProjectName} · Worktree 隔离目录 (${cwdPath})`
      : `${mainProjectName}${cwdPath ? ` (${cwdPath})` : ""}`;
  }, [
    isDraft,
    draftMode,
    mainProjectName,
    session.draftGit?.worktreePath,
    concurrentLocalSession,
    isWorktree,
    cwdPath,
  ]);

  const branchPillTitle = useMemo(() => {
    if (isDraft && draftMode === "worktree") {
      const base =
        session.draftGit?.baseBranch?.trim() || branchName || "当前分支";
      return `${branchPillLabel} · 基于 ${base}`;
    }
    if (branchDrift) {
      return `分支已变更：${branchDrift.from} → ${branchDrift.to}`;
    }
    if (effectiveDirtyCount > 0) {
      return `${branchPillLabel} · 未提交 ${effectiveDirtyCount}`;
    }
    return branchPillLabel;
  }, [
    isDraft,
    draftMode,
    session.draftGit?.baseBranch,
    branchName,
    branchPillLabel,
    branchDrift,
    effectiveDirtyCount,
  ]);

  // Sibling & subagent switcher candidates aligned with g p / [ s / ] s
  const siblingSwitchCandidates = useMemo(() => {
    const allSessions = (snapshot?.sessions ?? []).filter(
      (s) => !s.archived && !s.isDraft && s.origin !== "sidecar",
    );
    const items: Array<{
      readonly id: string;
      readonly title: string;
      readonly status: SessionItem["status"];
      readonly relation: "parent" | "sibling" | "subagent" | "work_peer";
      readonly roleId?: string;
      readonly roleName?: string;
      readonly shortcut?: string;
    }> = [];
    const seen = new Set<string>();

    const push = (
      s: SessionItem,
      relation: "parent" | "sibling" | "subagent" | "work_peer",
      shortcut?: string,
    ) => {
      if (seen.has(s.id)) return;
      seen.add(s.id);
      items.push({
        id: s.id,
        title: s.subagentLabel || s.subagentName || s.title,
        status: s.status,
        relation,
        ...(s.roleId ? { roleId: s.roleId } : {}),
        ...(s.roleName ? { roleName: s.roleName } : {}),
        ...(shortcut ? { shortcut } : {}),
      });
    };

    if (isSubagent && session.parentSessionId) {
      if (parentSession) push(parentSession, "parent", "g p");
      const peers = allSessions.filter(
        (s) =>
          s.origin === "subagent" &&
          s.parentSessionId === session.parentSessionId,
      );
      for (const peer of peers) {
        push(peer, "sibling", peer.id === session.id ? undefined : "[ s / ] s");
      }
    } else {
      const children = allSessions.filter(
        (s) => s.origin === "subagent" && s.parentSessionId === session.id,
      );
      for (const child of children) push(child, "subagent");

      if (linkedWork) {
        const bindings =
          snapshot?.workByNode?.[session.hostId]?.bridge?.sessionBindings ?? {};
        for (const s of allSessions) {
          if (s.origin === "subagent") continue;
          if (
            bindings[s.id] === linkedWork.id ||
            s.workId === linkedWork.id ||
            s.pendingWorkId === linkedWork.id
          ) {
            push(s, "work_peer");
          }
        }
      } else {
        const sameProject = allSessions
          .filter(
            (s) =>
              s.origin !== "subagent" &&
              s.hostId === session.hostId &&
              s.project === session.project,
          )
          .slice(0, 8);
        for (const peer of sameProject) push(peer, "sibling");
      }
    }
    return items;
  }, [
    isSubagent,
    linkedWork,
    parentSession,
    session.hostId,
    session.id,
    session.parentSessionId,
    session.project,
    snapshot?.sessions,
    snapshot?.workByNode,
  ]);

  const handleJumpSession = useCallback(
    (targetId: string) => {
      setOpenPicker(null);
      if (targetId === session.id) return;
      if (onSelectSession) onSelectSession(targetId);
      else void bridge.selectSession(targetId);
    },
    [bridge, onSelectSession, session.id],
  );

  const crumbProjectLabel =
    linkedWork?.projectKey?.trim() || mainProjectName || "";

  return (
    <div className="thread-header thread-header-surface">
      <div className="thread-header-left">
        {/* 4-Level Return Breadcrumb: 全局总览 › <项目> [› <事项>] › <会话 ▾> */}
        {(onOpenBridge || onFocusProjectInGraph || linkedWork) && (
          <nav
            className="thread-work-crumb thread-four-level-crumb"
            aria-label="会话层级导航"
            data-testid={
              linkedWork ? "thread-work-breadcrumb" : "thread-nav-breadcrumb"
            }
          >
            <button
              type="button"
              className="thread-work-crumb-root"
              onClick={() => {
                if (onOpenBridge) onOpenBridge();
                else if (linkedWork) onOpenWorkHome?.(linkedWork.id);
              }}
              title="返回全局总览 (g m)"
              data-testid="thread-work-bridge-btn"
            >
              <Layers size={11} aria-hidden="true" />
              <span>全局总览</span>
            </button>

            {crumbProjectLabel && (
              <>
                <ChevronRight
                  size={11}
                  className="thread-work-crumb-sep"
                  aria-hidden="true"
                />
                <button
                  type="button"
                  className="thread-work-crumb-project"
                  onClick={() => {
                    if (onFocusProjectInGraph) {
                      onFocusProjectInGraph(crumbProjectLabel);
                    } else if (onOpenBridge) {
                      onOpenBridge();
                    }
                  }}
                  title={`在全局图谱中聚焦「${crumbProjectLabel}」`}
                  data-testid="thread-crumb-project-btn"
                >
                  <span>{crumbProjectLabel}</span>
                </button>
              </>
            )}

            {linkedWork && (
              <>
                <ChevronRight
                  size={11}
                  className="thread-work-crumb-sep"
                  aria-hidden="true"
                />
                <button
                  type="button"
                  className="thread-work-crumb-title"
                  onClick={() => {
                    if (onOpenWorkHome) onOpenWorkHome(linkedWork.id);
                    else onOpenBridge?.();
                  }}
                  title={`打开事项：${linkedWork.title} · ${WORK_STATUS_LABEL[linkedWork.status]}`}
                  aria-label={`打开事项：${linkedWork.title} · ${WORK_STATUS_LABEL[linkedWork.status]}`}
                  data-testid="thread-work-home-btn"
                >
                  <WorkStatusMark
                    status={linkedWork.status}
                    size={11}
                    pulse={false}
                    decorative
                  />
                  <span>{linkedWork.title}</span>
                </button>
                {!isSubagent && onUnbindFromWork && (
                  <button
                    type="button"
                    className="thread-work-crumb-unbind"
                    disabled={workBindBusy}
                    onClick={() => void handleUnbindWork()}
                    aria-label="取消关联"
                    title={isDraft ? "取消事项关联，转为独立草稿" : "取消关联到事项"}
                    data-testid="thread-work-unbind-btn"
                  >
                    <X size={10} aria-hidden="true" />
                  </button>
                )}
              </>
            )}

            <ChevronRight
              size={11}
              className="thread-work-crumb-sep"
              aria-hidden="true"
            />
          </nav>
        )}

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
        ) : isSubagent ? (
          <>
            <div
              className="thread-subagent-crumb"
              data-testid="thread-subagent-breadcrumb"
            >
              {session.parentSessionId && (
                <>
                  <button
                    type="button"
                    className="thread-subagent-parent-btn"
                    onClick={() => {
                      const parentId = session.parentSessionId;
                      if (!parentId) return;
                      if (onSelectSession) onSelectSession(parentId);
                      else void bridge.selectSession(parentId);
                    }}
                    title="返回父会话 (g p)"
                    data-testid="thread-subagent-parent-link"
                  >
                    <ArrowLeft size={11} aria-hidden="true" />
                    <span className="thread-subagent-parent-title">
                      {parentSession?.title || "父会话"}
                    </span>
                  </button>
                  <ChevronRight
                    size={12}
                    className="thread-subagent-sep"
                    aria-hidden="true"
                  />
                </>
              )}
              <span
                className="thread-title-btn thread-title-readonly thread-subagent-title"
                title={session.subagentLabel || session.title}
                data-testid="thread-subagent-title"
              >
                {session.subagentLabel || session.title}
              </span>
            </div>
            <span
              className={`thread-fork-pill thread-subagent-pill ${
                isSubagentContinuable ? "is-continuable" : "is-readonly"
              }`}
              title={
                isSubagentContinuable
                  ? "可续聊子代理：可直接发送后续指令"
                  : "一次性子代理：仅支持只读查看"
              }
              data-testid="thread-subagent-mode-pill"
            >
              <Bot size={10} aria-hidden="true" />
              <span>
                {isSubagentContinuable ? "子代理 · 可续聊" : "子代理 · 只读"}
              </span>
            </span>
            {isArchived && (
              <span
                className="thread-fork-pill thread-archived-pill"
                title="此会话已归档，当前为只读模式"
                data-testid="thread-archived-pill"
              >
                <Archive size={10} aria-hidden="true" />
                <span>已归档</span>
              </span>
            )}
          </>
        ) : isArchived ? (
          <>
            <span
              className="thread-title-btn thread-title-readonly"
              title={session.title}
            >
              {session.title}
            </span>
            <span
              className="thread-fork-pill thread-archived-pill"
              title="此会话已归档，当前为只读模式"
              data-testid="thread-archived-pill"
            >
              <Archive size={10} aria-hidden="true" />
              <span>已归档</span>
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

        {/* Sibling / Subagent Switcher (<会话 ▾>) aligned with g p / [ s / ] s */}
        {!isDraft && siblingSwitchCandidates.length > 1 && (
          <div className="pop-anchor thread-siblings-anchor" ref={siblingsRef}>
            <button
              type="button"
              className={`thread-siblings-trigger${openPicker === "siblings" ? " open" : ""}`}
              onClick={() =>
                setOpenPicker((v) => (v === "siblings" ? null : "siblings"))
              }
              aria-expanded={openPicker === "siblings"}
              aria-haspopup="dialog"
              aria-label="切换同事项或子代理会话"
              title="切换关联会话 / 子代理 (g p · [ s · ] s)"
              data-testid="thread-session-switcher-trigger"
            >
              <ChevronDown size={11} aria-hidden="true" />
            </button>
            {openPicker === "siblings" && (
              <div
                className="popover-menu drop-down thread-siblings-popover"
                role="dialog"
                aria-label="切换关联会话与子代理"
                data-testid="thread-session-switcher-popover"
              >
                <div className="popover-label">
                  {isSubagent
                    ? "父会话与同级子代理"
                    : linkedWork
                      ? `「${linkedWork.title}」关联会话`
                      : "同项目会话"}
                </div>
                <div className="thread-work-bind-list">
                  {siblingSwitchCandidates.map((cand) => {
                    const isCurrent = cand.id === session.id;
                    const roleLabel = formatMetisRoleLabel(
                      cand.roleId,
                      cand.roleName ?? snapshot?.rolesByNode?.[session.hostId],
                    );
                    return (
                      <button
                        key={cand.id}
                        type="button"
                        className={`popover-item thread-work-bind-option${
                          isCurrent ? " is-current" : ""
                        }`}
                        onClick={() => handleJumpSession(cand.id)}
                        data-testid={`thread-sibling-option-${cand.id}`}
                      >
                        <span
                          className={`bridge-session-dot is-${cand.status}`}
                          aria-hidden="true"
                        />
                        <span className="thread-work-bind-option-title">
                          {cand.relation === "subagent" ? `↳ ${cand.title}` : cand.title}
                        </span>
                        {roleLabel && (
                          <span
                            className="thread-sibling-role-badge"
                            data-testid={`thread-sibling-role-${cand.id}`}
                          >
                            {roleLabel}
                          </span>
                        )}
                        {isCurrent ? (
                          <span className="work-muted-hint">当前</span>
                        ) : cand.shortcut ? (
                          <kbd className="kbd mono">{cand.shortcut}</kbd>
                        ) : cand.relation === "parent" ? (
                          <span className="work-muted-hint">父会话</span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}

        {!isDraft && !isSubagent && forkParentSessionId &&
          (forkParentSession ? (
            <button
              type="button"
              className="thread-fork-pill thread-fork-pill-link mono"
              data-testid="thread-fork-lineage-btn"
              title={
                forkParentSession.archived
                  ? `返回分叉父会话（已归档）：${forkParentSession.title}`
                  : `返回分叉父会话：${forkParentSession.title}`
              }
              aria-label={
                forkParentSession.archived
                  ? `返回分叉父会话（已归档）：${forkParentSession.title}`
                  : `返回分叉父会话：${forkParentSession.title}`
              }
              onClick={() => {
                if (onSelectSession) onSelectSession(forkParentSession.id);
                else void bridge.selectSession(forkParentSession.id);
              }}
            >
              <GitFork size={11} aria-hidden="true" />
              <span>
                Fork
                {session.forkedAtSeq !== undefined
                  ? ` #${session.forkedAtSeq}`
                  : ""}
              </span>
            </button>
          ) : (
            <span
              className="thread-fork-pill thread-fork-pill-missing mono"
              data-testid="thread-fork-lineage-missing"
              title="原会话已删除"
            >
              <GitFork size={11} aria-hidden="true" />
              <span>
                Fork
                {session.forkedAtSeq !== undefined
                  ? ` #${session.forkedAtSeq}`
                  : ""}
              </span>
            </span>
          ))}

        {!isDraft &&
          !isSubagent &&
          !linkedWork &&
          !isArchived &&
          bindableWorks.length > 0 &&
          onBindToWork ? (
          <div className="pop-anchor thread-work-bind-anchor" ref={workBindRef}>
            <button
              type="button"
              className={`thread-work-bind-btn${openPicker === "work-bind" ? " open" : ""}`}
              onClick={() =>
                setOpenPicker((v) => (v === "work-bind" ? null : "work-bind"))
              }
              aria-expanded={openPicker === "work-bind"}
              aria-haspopup="dialog"
              aria-label="关联到事项"
              title="将当前对话关联到已有事项"
              data-testid="thread-work-bind-trigger"
            >
              <Link2 size={11} aria-hidden="true" />
              <span>关联到事项</span>
              <ChevronDown size={10} className="thread-ws-chevron" aria-hidden="true" />
            </button>
            {openPicker === "work-bind" && (
              <div
                className="popover-menu drop-down thread-work-popover"
                role="dialog"
                aria-label="关联到事项"
                data-testid="thread-work-bind-popover"
              >
                <div className="popover-label">选择要关联的事项</div>
                <div className="thread-work-bind-list">
                  {bindableWorks.map((w) => (
                    <button
                      key={w.id}
                      type="button"
                      className="popover-item thread-work-bind-option"
                      disabled={workBindBusy}
                      onClick={() => void handleSelectBindWork(w.id)}
                      data-testid={`thread-work-bind-option-${w.id}`}
                    >
                      <WorkStatusMark
                        status={w.status}
                        size={12}
                        pulse={false}
                        decorative
                      />
                      <span className="thread-work-bind-option-title">
                        {w.title}
                      </span>
                      <span
                        className={`thread-work-bind-option-status status-${w.status}`}
                      >
                        {WORK_STATUS_LABEL[w.status] ?? w.status}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        ) : null}

        <span className="thread-header-divider" aria-hidden="true" />

        {isSubagent ? (
          <span
            className="thread-ws-readonly"
            title={
              cwdPath
                ? `${mainProjectName}${branchName ? ` / ${branchName}` : ""} (${cwdPath})`
                : mainProjectName
            }
            data-testid="thread-subagent-workspace-chip"
          >
            {isEffectiveWorktree ? (
              <GitFork size={11} className="thread-ws-icon thread-ws-icon-wt" />
            ) : (
              <Folder size={11} className="thread-ws-icon" />
            )}
            <span className="thread-ws-project">{mainProjectName}</span>
            {isGitRepo && branchName && (
              <>
                <span className="thread-ws-sep" aria-hidden="true">
                  /
                </span>
                <GitBranch size={11} className="thread-ws-icon" />
                <span className="thread-ws-branch mono">{branchName}</span>
              </>
            )}
            {attachedAdditionalDirs.length > 0 && (
              <span
                className="thread-extra-dirs-pill mono"
                data-testid="thread-extra-dirs-pill"
                title={extraDirsTooltip}
              >
                +{attachedAdditionalDirs.length}
              </span>
            )}
          </span>
        ) : isGitRepo ? (
          <div className="thread-git-cluster">
            <div className="pop-anchor thread-ws-anchor">
              <button
                ref={wtTriggerRef}
                type="button"
                className={`thread-ws-pill ${openPicker === "worktree" ? "open" : ""} ${isDraft ? "is-draft" : ""} ${isEffectiveWorktree ? "is-worktree" : ""} ${wsPulsing ? "pulse" : ""}`}
                onClick={() => toggleHeaderPicker("worktree")}
                aria-expanded={openPicker === "worktree"}
                aria-haspopup="dialog"
                aria-label="选择工作区或 Worktree"
                title={worktreePillTitle}
                data-testid="thread-workspace-pill"
                data-worktree={isEffectiveWorktree ? "true" : undefined}
              >
                {isEffectiveWorktree ? (
                  <GitFork
                    size={11}
                    className="thread-ws-icon thread-ws-icon-wt"
                  />
                ) : (
                  <Folder size={11} className="thread-ws-icon" />
                )}
                <span className="thread-ws-project">{mainProjectName}</span>
                {concurrentLocalSession && (
                  <span
                    className="thread-ws-conflict-dot"
                    title={`主仓有运行中会话：${concurrentLocalSession.title}，建议改用 Worktree 隔离`}
                    aria-label="主仓有运行中会话"
                    data-testid="thread-ws-conflict-dot"
                  />
                )}
                <ChevronDown size={11} className="thread-ws-chevron" />
              </button>

              {attachedAdditionalDirs.length > 0 && (
                <button
                  type="button"
                  className="thread-extra-dirs-pill mono"
                  data-testid="thread-extra-dirs-pill"
                  aria-label={`附加参考目录 ${attachedAdditionalDirs.length} 个`}
                  title={extraDirsTooltip}
                  onClick={() => toggleHeaderPicker("worktree")}
                >
                  +{attachedAdditionalDirs.length}
                </button>
              )}

              {openPicker === "worktree" && (
                <WorktreePickerPopover
                  session={session}
                  host={sessionHost}
                  gitStatus={gitStatus}
                  worktreesResult={worktreesResult}
                  loadingWorktrees={loadingWorktrees}
                  allSessions={snapshot?.sessions ?? []}
                  placement="down"
                  anchorRef={wtTriggerRef}
                  isDraft={isDraft}
                  hostOffline={isHostOffline}
                  isBusy={isSessionBusy}
                  isArchived={isArchived}
                  switchableWorkspaces={switchableWorkspaces}
                  onClose={() => setOpenPicker(null)}
                  onSelectDraftGit={handleSelectDraftGit}
                  onCreateSessionInWorktree={handleCreateSessionInWorktree}
                  onSwitchDraftWorkspace={onSwitchWorkspace}
                  onPickProjectFolder={onPickProjectFolder}
                  onRequestRemoveWorktree={(wt) => setRemoveTargetWt(wt)}
                  onCopyPath={(p) => void handleCopyPath(p)}
                  onOpenDir={handleOpenDir}
                  onBrowseDirectory={onBrowseDirectory}
                  onOpenSettings={
                    onOpenSettings
                      ? () => onOpenSettings("workspaces")
                      : undefined
                  }
                  onRefreshWorktrees={handleRefreshWorktrees}
                  onRefreshBranches={handleRefreshBranches}
                />
              )}
            </div>

            <span className="thread-git-sep" aria-hidden="true">
              /
            </span>

            <div className="pop-anchor thread-ws-anchor">
              <button
                ref={branchTriggerRef}
                type="button"
                className={`thread-ws-pill thread-branch-pill ${openPicker === "branch" ? "open" : ""} ${branchDrift ? "has-drift" : ""} ${isDraft && draftMode === "worktree" ? "is-new-branch" : ""}`}
                onClick={() => toggleHeaderPicker("branch")}
                aria-expanded={openPicker === "branch"}
                aria-haspopup="dialog"
                aria-label="切换或创建 Git 分支"
                title={branchPillTitle}
                data-testid="thread-branch-pill"
              >
                <GitBranch size={11} className="thread-ws-icon" />
                <span className="thread-ws-branch mono">{branchPillLabel}</span>
                {!branchDrift && effectiveDirtyCount > 0 && (
                  <span
                    className="thread-ws-dirty-dot"
                    title={`未提交改动 ${effectiveDirtyCount} 处`}
                    aria-label={`未提交改动 ${effectiveDirtyCount} 处`}
                  />
                )}
                {branchDrift && (
                  <span
                    className="thread-ws-drift-dot"
                    title={`分支已变更：${branchDrift.from} → ${branchDrift.to}`}
                    aria-label={`分支已变更：${branchDrift.from} → ${branchDrift.to}`}
                    data-testid="thread-ws-drift-dot"
                  />
                )}
                <ChevronDown size={11} className="thread-ws-chevron" />
              </button>

              {openPicker === "branch" && (
                <BranchPickerPopover
                  session={session}
                  gitStatus={effectiveGitStatus}
                  worktreesResult={worktreesResult}
                  isDraft={isDraft}
                  hostOffline={isHostOffline}
                  isBusy={isSessionBusy}
                  isArchived={isArchived}
                  branchDrift={branchDrift}
                  placement="down"
                  anchorRef={branchTriggerRef}
                  onClose={() => setOpenPicker(null)}
                  onCheckoutBranch={handleBranchCheckout}
                  onReuseWorktreeForBranch={handleReuseWorktreeForBranch}
                  onSelectDraftBaseBranch={handleSelectDraftBaseBranch}
                  onSelectDraftNewBranch={handleSelectDraftNewBranch}
                  onAcceptBranchDrift={onAcknowledgeBranchDrift}
                  onRefreshGit={handleRefreshBranches}
                />
              )}
            </div>
          </div>
        ) : (
          <div className="pop-anchor thread-ws-anchor" ref={plainWsRef}>
            <button
              type="button"
              className={`thread-ws-pill ${openPicker === "plain-ws" ? "open" : ""} ${isDraft ? "is-draft" : ""} ${wsPulsing ? "pulse" : ""}`}
              onClick={() =>
                setOpenPicker((v) => (v === "plain-ws" ? null : "plain-ws"))
              }
              aria-expanded={openPicker === "plain-ws"}
              aria-haspopup="dialog"
              aria-label="工作区详情"
              title={cwdPath ? `${mainProjectName} (${cwdPath})` : mainProjectName}
              data-testid="thread-workspace-pill"
            >
              <Folder size={11} className="thread-ws-icon" />
              <span className="thread-ws-project">{mainProjectName}</span>
              <ChevronDown size={11} className="thread-ws-chevron" />
            </button>

            {attachedAdditionalDirs.length > 0 && (
              <button
                type="button"
                className="thread-extra-dirs-pill mono"
                data-testid="thread-extra-dirs-pill"
                aria-label={`附加参考目录 ${attachedAdditionalDirs.length} 个`}
                title={extraDirsTooltip}
                onClick={() =>
                  setOpenPicker((v) => (v === "plain-ws" ? null : "plain-ws"))
                }
              >
                +{attachedAdditionalDirs.length}
              </button>
            )}

            {openPicker === "plain-ws" && (
              <div
                className="popover-menu drop-down thread-ws-popover"
                role="dialog"
                aria-label="工作区详情"
                data-testid="thread-workspace-popover"
              >
                <div className="thread-ws-pop-head">
                  <span className="thread-ws-pop-title">{mainProjectName}</span>
                  <span
                    className="thread-ws-host-badge"
                    title={session.hostName || workspaceHostBadge}
                  >
                    {workspaceHostBadge}
                  </span>
                </div>
                <div className="thread-ws-path-section">
                  <div className="thread-ws-path-head">
                    <span className="thread-ws-label">路径</span>
                    <div className="thread-ws-actions">
                      {hasPath && (
                        <button
                          type="button"
                          className={`thread-ws-action-btn ${copiedPath ? "copied" : ""}`}
                          onClick={() => void handleCopyPath(cwdPath)}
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
                          className="thread-ws-action-btn"
                          onClick={() => {
                            handleOpenDir(cwdPath);
                            setOpenPicker(null);
                          }}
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
                        {switchableWorkspaces.map((ws) => {
                          const isCurrent =
                            ws.hostId === session.hostId &&
                            ws.project === session.project;
                          return (
                            <button
                              key={`${ws.hostId}:${ws.project}`}
                              type="button"
                              className={`popover-item thread-ws-switch-item ${isCurrent ? "active" : ""}`}
                              onClick={() => {
                                setOpenPicker(null);
                                if (!isCurrent) {
                                  onSwitchWorkspace?.(ws.hostId, ws.project);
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
                                  title={ws.project}
                                >
                                  {ws.project}
                                </span>
                                {(onlineHosts.length > 1 ||
                                  ws.isLocalHost === false) &&
                                  ws.hostName && (
                                    <span
                                      className="thread-ws-switch-host"
                                      title={ws.hostName}
                                    >
                                      {ws.hostName}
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
                          setOpenPicker(null);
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

                {attachedAdditionalDirs.length > 0 && (
                  <>
                    <div className="popover-sep" />
                    <div
                      className="thread-ws-extra-dirs"
                      data-testid="plain-ws-popover-extra-dirs"
                    >
                      <div className="popover-label">
                        附加参考目录（只读 · {attachedAdditionalDirs.length}）
                      </div>
                      <div className="thread-ws-extra-dirs-list">
                        {attachedAdditionalDirs.map((dir) =>
                          onBrowseDirectory ? (
                            <button
                              key={dir}
                              type="button"
                              className="thread-ws-extra-dir-row clickable"
                              title={`在文件面板中浏览 ${dir}`}
                              onClick={() => {
                                setOpenPicker(null);
                                onBrowseDirectory(dir);
                              }}
                              data-testid="plain-ws-popover-extra-dir-btn"
                              data-dir-path={dir}
                            >
                              <FolderPlus
                                size={11}
                                className="thread-ws-extra-dir-icon"
                                aria-hidden="true"
                              />
                              <span className="thread-ws-extra-dir-path mono">
                                {dir}
                              </span>
                            </button>
                          ) : (
                            <div
                              key={dir}
                              className="thread-ws-extra-dir-row"
                              title={dir}
                            >
                              <FolderPlus
                                size={11}
                                className="thread-ws-extra-dir-icon"
                                aria-hidden="true"
                              />
                              <span className="thread-ws-extra-dir-path mono">
                                {dir}
                              </span>
                            </div>
                          ),
                        )}
                      </div>
                    </div>
                  </>
                )}

                {onOpenSettings && (
                  <>
                    <div className="popover-sep" />
                    <button
                      type="button"
                      className="popover-item thread-ws-manage-btn"
                      onClick={() => {
                        setOpenPicker(null);
                        onOpenSettings("workspaces");
                      }}
                      data-testid="thread-ws-manage-workspaces"
                    >
                      <span className="menu-item-label">
                        <SlidersHorizontal size={12} />
                        <span>管理工作区…</span>
                      </span>
                    </button>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      <div className="thread-header-right">
        {session.isRemote && (
          <span
            className={`thread-remote-chip ${remoteStatusClass}`}
            title={
              sessionHost && sessionHost.status !== "online"
                ? `${session.hostName} · ${formatHostStatusFull(sessionHost.status)}`
                : `远程节点 · ${session.hostName}`
            }
            data-testid="thread-remote-chip"
          >
            {sessionHost && sessionHost.status !== "online" && (
              <span
                className={`status-dot ${hostStatusDotClass(sessionHost.status)}`}
                aria-hidden="true"
              />
            )}
            <Server size={11} className="thread-remote-icon" />
            <span className="thread-remote-name">{session.hostName}</span>
          </span>
        )}

        {diffStatText && onOpenDiff && (
          <button
            type="button"
            className={`thread-diff-pill mono ${diffPanelOpen ? "active" : ""}`}
            onClick={() => onOpenDiff()}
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

        {artifactCount > 0 && (
          <button
            type="button"
            className={`thread-artifact-pill ${artifactsPanelOpen ? "active" : ""}`}
            onClick={() => {
              bridge.markArtifactsRead?.(session.id);
              onOpenArtifacts?.();
            }}
            aria-label={`查看产物文档 (${artifactCount})`}
            aria-pressed={artifactsPanelOpen}
            title="打开产物文档面板 (g r)"
            data-testid="thread-artifact-pill"
          >
            {session.hasUnreadArtifacts && (
              <span
                className="thread-artifact-unread-dot"
                aria-hidden="true"
                data-testid="thread-artifact-unread-dot"
              />
            )}
            <FileText size={12} className="thread-artifact-icon" />
            <span>文档</span>
            <span className="thread-artifact-count tnum">{artifactCount}</span>
          </button>
        )}

        <div className="pop-anchor" ref={menuRef}>
          <button
            type="button"
            className="icon-btn"
            onClick={() => setOpenPicker((v) => (v === "menu" ? null : "menu"))}
            aria-expanded={openPicker === "menu"}
            aria-label="当前会话视图与导出菜单"
            title={isDraft ? "显示密度" : "显示密度与导出"}
          >
            <MoreHorizontal size={15} />
          </button>
          {openPicker === "menu" && (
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
                    setOpenPicker(null);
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
                  {!isSubagent && (isArchived || !sidebarOpen) && (
                    <>
                      <div className="popover-sep" />
                      {isArchived ? (
                        (isArchivedCwdMissing ??
                        (snapshot
                          ? isSessionCwdMissing(session, snapshot)
                          : false)) ? (
                          <button
                            type="button"
                            className="popover-item"
                            disabled={isHostOffline || !onContinueInMainRepo}
                            title={
                              isHostOffline
                                ? "节点离线，重连后可在主仓新建会话"
                                : "在主仓库新建草稿会话继续"
                            }
                            onClick={() => {
                              onContinueInMainRepo?.(session);
                              setOpenPicker(null);
                            }}
                          >
                            <span
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 6,
                              }}
                            >
                              <CornerUpRight size={13} /> 在主仓新建会话
                            </span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="popover-item"
                            disabled={isHostOffline}
                            title={
                              isHostOffline
                                ? "节点离线，重连后可恢复会话"
                                : undefined
                            }
                            onClick={() => {
                              if (onRestoreSession)
                                onRestoreSession(session.id);
                              else onArchiveToggle(session.id);
                              setOpenPicker(null);
                            }}
                          >
                            <span
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 6,
                              }}
                            >
                              <RotateCcw size={13} /> 恢复会话
                            </span>
                          </button>
                        )
                      ) : (
                        <button
                          type="button"
                          className="popover-item"
                          onClick={() => {
                            onArchiveToggle(session.id);
                            setOpenPicker(null);
                          }}
                        >
                          <span
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 6,
                            }}
                          >
                            <Archive size={13} /> 归档会话
                          </span>
                        </button>
                      )}
                      {isArchived &&
                        isAcpSession(session) &&
                        onRequestDeleteSession && (
                          <>
                            <div className="popover-sep" />
                            <button
                              type="button"
                              className="popover-item archive-menu-danger"
                              disabled={isHostOffline}
                              title={
                                isHostOffline
                                  ? "主机离线，暂无法删除"
                                  : "永久删除此 ACP 会话记录"
                              }
                              onClick={() => {
                                setOpenPicker(null);
                                onRequestDeleteSession(session);
                              }}
                            >
                              <span
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: 6,
                                }}
                              >
                                <Trash2 size={13} /> 永久删除会话…
                              </span>
                            </button>
                          </>
                        )}
                    </>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {resolvedRemoveTargetWt && (
        <WorktreeRemoveConfirmModal
          hostId={session.hostId}
          hostName={session.hostName || workspaceHostBadge}
          worktreePath={resolvedRemoveTargetWt.path}
          repoRoot={mainRepoRoot || undefined}
          branch={
            resolvedRemoveTargetWt.detached
              ? undefined
              : resolvedRemoveTargetWt.branch?.trim() || undefined
          }
          isManaged={resolvedRemoveTargetIsManaged}
          pathExists={resolvedRemoveTargetWt.pathExists}
          dirtyCount={
            resolvedRemoveTargetWt.dirtyCount !== undefined
              ? resolvedRemoveTargetWt.dirtyCount
              : sameWorkspacePath(resolvedRemoveTargetWt.path, cwdPath)
                ? gitStatus?.dirtyCount
                : undefined
          }
          activeIdleSessionCount={wtSessionStats.idleCount}
          activeIdleAcpSessionCount={wtSessionStats.acpIdleCount}
          activeBusySessionCount={wtSessionStats.busyCount}
          onProbeStatus={
            isHostOffline ? undefined : handleProbeRemoveWorktreeStatus
          }
          onConfirm={handleConfirmRemoveWorktree}
          onClose={() => setRemoveTargetWt(null)}
          onJumpToBusySession={
            wtSessionStats.jumpTarget
              ? () => {
                  const target = wtSessionStats.jumpTarget;
                  if (target) void bridge.selectSession(target.id);
                }
              : undefined
          }
        />
      )}

      {worktreeNotice &&
        typeof document !== "undefined" &&
        document.body &&
        createPortal(
          <div
            className="wt-notice-toast"
            role="status"
            aria-live="polite"
            data-testid="worktree-remove-notice"
          >
            {worktreeNotice.tone === "info" ? (
              <Check
                size={13}
                className="wt-notice-toast-icon"
                style={{ color: "var(--metis-status-online)" }}
                aria-hidden="true"
              />
            ) : (
              <AlertTriangle
                size={13}
                className="wt-notice-toast-icon"
                aria-hidden="true"
              />
            )}
            <span
              className="wt-notice-toast-text"
              title={worktreeNotice.message}
            >
              {worktreeNotice.message}
            </span>
            <button
              type="button"
              className="icon-btn icon-btn-sm wt-notice-toast-close"
              onClick={() => setWorktreeNotice(null)}
              aria-label="关闭提示"
              title="关闭提示"
            >
              <X size={12} />
            </button>
          </div>,
          document.body,
        )}
    </div>
  );
}
