import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  ArrowLeft,
  Check,
  ChevronRight,
  Copy,
  Folder,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitFork,
  Loader2,
  Plus,
  Search,
  SlidersHorizontal,
  Trash2,
  X,
} from "lucide-react";
import { validateWorktreeBranchName } from "../bridge/electron-actions";
import {
  pathBaseName,
  sameWorkspacePath,
  workspaceGitKey,
} from "../bridge/path-utils";
import type {
  DraftGitConfig,
  HostNode,
  SessionItem,
  WorkspaceGitBranchInfo,
  WorkspaceGitStatus,
  WorkspaceGitWorktreeEntry,
  WorkspaceGitWorktreesResult,
} from "../bridge/types";

export interface SwitchableWorkspaceOption {
  readonly hostId: string;
  readonly hostName?: string;
  readonly isLocalHost?: boolean;
  readonly project: string;
  readonly cwd: string;
  readonly isGitRepo?: boolean;
}

export interface WorktreePickerPopoverProps {
  readonly session: SessionItem;
  readonly host?: HostNode | null;
  readonly gitStatus?: WorkspaceGitStatus;
  readonly worktreesResult?: WorkspaceGitWorktreesResult;
  readonly loadingWorktrees?: boolean;
  readonly allSessions: readonly SessionItem[];
  readonly placement: "down" | "up";
  readonly anchorRef?: RefObject<HTMLElement | null>;
  readonly isDraft: boolean;
  readonly hostOffline: boolean;
  readonly isBusy: boolean;
  readonly isArchived: boolean;
  readonly switchableWorkspaces?: readonly SwitchableWorkspaceOption[];
  readonly onClose: () => void;
  readonly onSelectDraftGit: (config: DraftGitConfig) => void;
  readonly onCreateSessionInWorktree: (
    hostId: string,
    project: string,
    config: DraftGitConfig,
  ) => void;
  readonly onSwitchDraftWorkspace?: (hostId: string, project: string) => void;
  readonly onPickProjectFolder?: (hostId: string) => void;
  readonly onRequestRemoveWorktree?: (wt: WorkspaceGitWorktreeEntry) => void;
  readonly onCopyPath: (cwd: string) => void;
  readonly onOpenDir: (cwd: string) => void;
  readonly onBrowseDirectory?: (dir: string) => void;
  readonly onOpenSettings?: () => void;
  readonly onRefreshWorktrees: () => void;
  readonly onRefreshBranches?: () => void;
}

type PickerPage = "main" | "create-worktree" | "switch-project";

interface MainActionItem {
  readonly id: string;
  readonly disabled?: boolean;
  readonly onSelect: () => void;
}

export function resolveSessionMainRepoRoot(
  session: SessionItem,
  gitStatus?: WorkspaceGitStatus,
  worktreesResult?: WorkspaceGitWorktreesResult,
): string {
  const fromWt = worktreesResult?.repoRoot?.trim();
  if (fromWt) return fromWt;
  const fromSessionMain = session.mainRepoRoot?.trim();
  if (fromSessionMain) return fromSessionMain;
  const fromGitMain = gitStatus?.mainRepoRoot?.trim();
  if (fromGitMain) return fromGitMain;
  const isWt = Boolean(session.isWorktree || gitStatus?.isWorktree);
  if (!isWt) {
    return (
      gitStatus?.repoRoot?.trim() ||
      session.repoRoot?.trim() ||
      session.cwd?.trim() ||
      ""
    );
  }
  return (
    session.repoRoot?.trim() ||
    gitStatus?.repoRoot?.trim() ||
    session.cwd?.trim() ||
    ""
  );
}

export function findWorktreesForSession(
  worktreesByRepo: Readonly<
    Record<string, WorkspaceGitWorktreesResult>
  > | undefined,
  session: SessionItem,
  gitStatus?: WorkspaceGitStatus,
): WorkspaceGitWorktreesResult | undefined {
  if (!worktreesByRepo || !session.hostId) return undefined;
  const candidates = [
    session.mainRepoRoot?.trim(),
    gitStatus?.mainRepoRoot?.trim(),
    session.repoRoot?.trim(),
    gitStatus?.repoRoot?.trim(),
    session.cwd?.trim(),
  ].filter((c): c is string => Boolean(c));

  for (const c of candidates) {
    const hit = worktreesByRepo[workspaceGitKey(session.hostId, c)];
    if (hit) return hit;
  }

  const prefix = `${session.hostId}::`;
  for (const [key, bucket] of Object.entries(worktreesByRepo)) {
    if (!key.startsWith(prefix)) continue;
    if (
      candidates.some(
        (c) =>
          sameWorkspacePath(bucket.repoRoot, c) ||
          bucket.worktrees.some((w) => sameWorkspacePath(w.path, c)),
      )
    ) {
      return bucket;
    }
  }
  return undefined;
}

export function compactBranchValidationReason(raw: string): string {
  const full = validateWorktreeBranchName(raw);
  if (!full) return "";
  if (full.includes("过长")) return "名称过长";
  if (full.includes("控制字符")) return "含非法控制字符";
  if (full.includes(".lock")) return "路径段不能以 .lock 结尾";
  return "分支名格式无效";
}

function isBusyStatus(status: SessionItem["status"]): boolean {
  return status === "running" || status === "approval" || status === "question";
}

function sanitizeRepoSlug(name: string): string {
  return name.trim().replace(/[^a-zA-Z0-9._-]+/g, "-") || "repo";
}

export interface AnchoredPopoverPosition {
  readonly left: number;
  readonly width: number;
  readonly top?: number;
  readonly bottom?: number;
  readonly maxHeight: number;
  readonly resolvedPlacement: "down" | "up";
}

export function useAnchoredPopoverPosition(
  anchorRef: RefObject<HTMLElement | null> | undefined,
  placement: "down" | "up",
): AnchoredPopoverPosition {
  const compute = useCallback((): AnchoredPopoverPosition => {
    const margin = 12;
    const gap = 6;
    const vw = typeof window !== "undefined" ? window.innerWidth : 1280;
    const vh = typeof window !== "undefined" ? window.innerHeight : 720;
    const width = Math.min(320, Math.max(220, vw - margin * 2));
    const rect = anchorRef?.current?.getBoundingClientRect();
    if (!rect) {
      return {
        left: margin,
        top: 50,
        width,
        maxHeight: Math.max(160, vh - 62),
        resolvedPlacement: placement,
      };
    }
    const left = Math.max(margin, Math.min(rect.left, vw - width - margin));
    const spaceBelow = vh - rect.bottom - gap - margin;
    const spaceAbove = rect.top - gap - margin;
    if (placement === "up") {
      if (spaceAbove >= 160 || spaceAbove >= spaceBelow) {
        return {
          left,
          width,
          bottom: vh - rect.top + gap,
          maxHeight: Math.max(140, spaceAbove),
          resolvedPlacement: "up",
        };
      }
      return {
        left,
        width,
        top: rect.bottom + gap,
        maxHeight: Math.max(140, spaceBelow),
        resolvedPlacement: "down",
      };
    }
    if (spaceBelow >= 180 || spaceBelow >= spaceAbove) {
      return {
        left,
        width,
        top: rect.bottom + gap,
        maxHeight: Math.max(140, spaceBelow),
        resolvedPlacement: "down",
      };
    }
    return {
      left,
      width,
      bottom: vh - rect.top + gap,
      maxHeight: Math.max(140, spaceAbove),
      resolvedPlacement: "up",
    };
  }, [anchorRef, placement]);

  const [pos, setPos] = useState<AnchoredPopoverPosition>(compute);

  useLayoutEffect(() => {
    const update = () => {
      const next = compute();
      setPos((prev) =>
        prev.left === next.left &&
        prev.width === next.width &&
        prev.top === next.top &&
        prev.bottom === next.bottom &&
        prev.maxHeight === next.maxHeight &&
        prev.resolvedPlacement === next.resolvedPlacement
          ? prev
          : next,
      );
    };
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [compute]);

  return pos;
}

export function usePortalDismiss(
  popoverRef: RefObject<HTMLElement | null>,
  anchorRef: RefObject<HTMLElement | null> | undefined,
  onClose: () => void,
): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target)) return;
      if (anchorRef?.current?.contains(target)) return;
      onCloseRef.current();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [popoverRef, anchorRef]);
}

export function WorktreePickerPopover({
  session,
  host,
  gitStatus,
  worktreesResult,
  loadingWorktrees = false,
  allSessions,
  placement,
  anchorRef,
  isDraft,
  hostOffline,
  isBusy,
  switchableWorkspaces = [],
  onClose,
  onSelectDraftGit,
  onCreateSessionInWorktree,
  onSwitchDraftWorkspace,
  onPickProjectFolder,
  onRequestRemoveWorktree,
  onCopyPath,
  onOpenDir,
  onBrowseDirectory,
  onOpenSettings,
  onRefreshWorktrees,
  onRefreshBranches,
}: WorktreePickerPopoverProps) {
  const baseId = useId();
  const [page, setPage] = useState<PickerPage>("main");
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [copied, setCopied] = useState(false);

  // Create-worktree subpage state
  const [createBranchInput, setCreateBranchInput] = useState(
    isDraft && session.draftGit?.mode === "worktree"
      ? (session.draftGit.branchName ?? "")
      : "",
  );
  const [baseSearch, setBaseSearch] = useState("");
  const [selectedBaseBranch, setSelectedBaseBranch] = useState("");

  // Switch-project subpage state
  const [projectQuery, setProjectQuery] = useState("");
  const [projectActiveIdx, setProjectActiveIdx] = useState(0);

  const popoverRef = useRef<HTMLDivElement | null>(null);
  const navByKeyRef = useRef(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const createInputRef = useRef<HTMLInputElement | null>(null);
  const projectSearchRef = useRef<HTMLInputElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const refreshWorktreesRef = useRef(onRefreshWorktrees);
  refreshWorktreesRef.current = onRefreshWorktrees;
  const refreshBranchesRef = useRef(onRefreshBranches);
  refreshBranchesRef.current = onRefreshBranches;

  const pos = useAnchoredPopoverPosition(anchorRef, placement);
  usePortalDismiss(popoverRef, anchorRef, onClose);

  useEffect(() => {
    if (!hostOffline) {
      refreshWorktreesRef.current();
    }
  }, [hostOffline]);

  useEffect(
    () => () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    },
    [],
  );

  useLayoutEffect(() => {
    if (page === "main") {
      searchInputRef.current?.focus();
    } else if (page === "create-worktree") {
      createInputRef.current?.focus();
    } else if (page === "switch-project") {
      projectSearchRef.current?.focus();
    }
  }, [page]);

  useEffect(() => {
    if (page === "create-worktree" && !hostOffline) {
      refreshBranchesRef.current?.();
    }
  }, [page, hostOffline]);

  const isCurrentWorktree = Boolean(session.isWorktree || gitStatus?.isWorktree);
  const mainRepoRoot = useMemo(
    () => resolveSessionMainRepoRoot(session, gitStatus, worktreesResult),
    [session, gitStatus, worktreesResult],
  );

  const mainWt = useMemo(
    () => worktreesResult?.worktrees.find((w) => w.isMain),
    [worktreesResult],
  );

  const linkedWorktrees = useMemo(
    () =>
      (worktreesResult?.worktrees ?? []).filter(
        (w) => !w.isMain && w.pathExists,
      ),
    [worktreesResult],
  );

  const mainProjectName = useMemo(() => {
    const rawProject = session.project?.trim() ?? "";
    if (isCurrentWorktree && mainRepoRoot) {
      const currentBranch = gitStatus?.branch?.trim() || session.branch?.trim();
      if (!rawProject || (currentBranch && rawProject === currentBranch)) {
        const base = pathBaseName(mainRepoRoot);
        if (base) return base;
      }
    }
    return rawProject || pathBaseName(mainRepoRoot) || "工作区";
  }, [
    session.project,
    session.branch,
    isCurrentWorktree,
    mainRepoRoot,
    gitStatus?.branch,
  ]);

  const mainBranch = useMemo(() => {
    if (mainWt?.branch?.trim()) return mainWt.branch.trim();
    if (!isCurrentWorktree) {
      const b = gitStatus?.branch?.trim() || session.branch?.trim();
      if (b) return b;
    }
    return "main";
  }, [mainWt, isCurrentWorktree, gitStatus?.branch, session.branch]);

  const localBranches = useMemo<readonly WorkspaceGitBranchInfo[]>(() => {
    const raw = gitStatus?.branches ?? [];
    const seen = new Set<string>();
    const list: WorkspaceGitBranchInfo[] = [];
    for (const b of raw) {
      if (b.isRemote) continue;
      const name = b.name.trim();
      if (!name || seen.has(name)) continue;
      seen.add(name);
      list.push(b);
    }
    if (list.length === 0 && mainBranch) {
      list.push({
        name: mainBranch,
        current: true,
        headSha: gitStatus?.headSha,
      });
    }
    list.sort((a, b) => Number(b.current) - Number(a.current));
    return list;
  }, [gitStatus?.branches, gitStatus?.headSha, mainBranch]);

  const defaultBaseBranch = useMemo(() => {
    const fromDraft = session.draftGit?.baseBranch?.trim();
    if (fromDraft) return fromDraft;
    if (!gitStatus?.detached && gitStatus?.branch?.trim()) {
      return gitStatus.branch.trim();
    }
    return mainBranch || "main";
  }, [session.draftGit?.baseBranch, gitStatus?.detached, gitStatus?.branch, mainBranch]);

  useEffect(() => {
    if (!selectedBaseBranch && defaultBaseBranch) {
      setSelectedBaseBranch(defaultBaseBranch);
    }
  }, [selectedBaseBranch, defaultBaseBranch]);

  const effectiveBaseBranch = selectedBaseBranch || defaultBaseBranch;

  // Count active / busy sessions per normalized cwd path on this host
  const sessionStatsForPath = useCallback(
    (targetPath: string): { activeCount: number; busyCount: number } => {
      if (!targetPath) return { activeCount: 0, busyCount: 0 };
      let activeCount = 0;
      let busyCount = 0;
      for (const s of allSessions) {
        if (s.archived || s.isDraft) continue;
        if (s.hostId !== session.hostId || !s.cwd) continue;
        if (!sameWorkspacePath(s.cwd, targetPath)) continue;
        activeCount += 1;
        if (isBusyStatus(s.status)) busyCount += 1;
      }
      return { activeCount, busyCount };
    },
    [allSessions, session.hostId],
  );

  const mainStats = useMemo(
    () => sessionStatsForPath(mainWt?.path || mainRepoRoot),
    [sessionStatsForPath, mainWt?.path, mainRepoRoot],
  );

  const mainDirtyCount =
    mainWt?.dirtyCount ?? (!isCurrentWorktree ? (gitStatus?.dirtyCount ?? 0) : 0);

  const currentWtEntry = useMemo(() => {
    if (isDraft || !isCurrentWorktree || !session.cwd) return undefined;
    return (worktreesResult?.worktrees ?? []).find(
      (w) => !w.isMain && sameWorkspacePath(w.path, session.cwd),
    );
  }, [isDraft, isCurrentWorktree, session.cwd, worktreesResult]);

  const isCurrentManagedWorktree = currentWtEntry
    ? currentWtEntry.isManaged
    : Boolean(!isDraft && isCurrentWorktree && session.isManagedWorktree);

  const effectiveCwd = useMemo(() => {
    if (
      isDraft &&
      session.draftGit?.mode === "existing-worktree" &&
      session.draftGit.worktreePath
    ) {
      return session.draftGit.worktreePath;
    }
    return session.cwd?.trim() ?? "";
  }, [isDraft, session.draftGit, session.cwd]);

  const trimmedQuery = query.trim();
  const normalizedQuery = trimmedQuery.toLowerCase();

  const showMainRow = useMemo(() => {
    if (!normalizedQuery) return true;
    return (
      "local".includes(normalizedQuery) ||
      "主仓".includes(normalizedQuery) ||
      mainProjectName.toLowerCase().includes(normalizedQuery) ||
      mainBranch.toLowerCase().includes(normalizedQuery)
    );
  }, [normalizedQuery, mainProjectName, mainBranch]);

  const filteredWorktrees = useMemo(() => {
    if (!normalizedQuery) return linkedWorktrees;
    return linkedWorktrees.filter((wt) => {
      const label = (wt.branch || pathBaseName(wt.path)).toLowerCase();
      return (
        label.includes(normalizedQuery) ||
        wt.path.toLowerCase().includes(normalizedQuery) ||
        pathBaseName(wt.path).toLowerCase().includes(normalizedQuery)
      );
    });
  }, [linkedWorktrees, normalizedQuery]);

  const inlineCreateSlug = useMemo(
    () => trimmedQuery.replace(/\s+/g, "-"),
    [trimmedQuery],
  );

  const hasExactWorktreeMatch = useMemo(() => {
    if (!inlineCreateSlug) return true;
    const lower = inlineCreateSlug.toLowerCase();
    return linkedWorktrees.some(
      (wt) =>
        wt.branch.toLowerCase() === lower ||
        pathBaseName(wt.path).toLowerCase() === lower,
    );
  }, [inlineCreateSlug, linkedWorktrees]);

  const showInlineCreate = Boolean(
    inlineCreateSlug && !hasExactWorktreeMatch && !hostOffline,
  );
  const inlineCreateError = useMemo(
    () =>
      showInlineCreate ? compactBranchValidationReason(inlineCreateSlug) : "",
    [showInlineCreate, inlineCreateSlug],
  );

  const draftMode = session.draftGit?.mode ?? "local";

  const isMainSelected = isDraft
    ? draftMode === "local"
    : !isCurrentWorktree;

  const handleSelectMain = useCallback(() => {
    if (isDraft) {
      onSelectDraftGit({ mode: "local" });
      onClose();
      return;
    }
    if (isCurrentWorktree) {
      onCreateSessionInWorktree(session.hostId, mainProjectName, {
        mode: "local",
      });
    }
    onClose();
  }, [
    isDraft,
    isCurrentWorktree,
    session.hostId,
    mainProjectName,
    onSelectDraftGit,
    onCreateSessionInWorktree,
    onClose,
  ]);

  const handleSelectWorktree = useCallback(
    (wt: WorkspaceGitWorktreeEntry) => {
      const cfg: DraftGitConfig = {
        mode: "existing-worktree",
        worktreePath: wt.path,
        ...(wt.branch ? { worktreeBranch: wt.branch } : {}),
        isManagedWorktree: wt.isManaged,
      };
      if (isDraft) {
        onSelectDraftGit(cfg);
        onClose();
        return;
      }
      if (!sameWorkspacePath(session.cwd, wt.path)) {
        onCreateSessionInWorktree(session.hostId, mainProjectName, cfg);
      }
      onClose();
    },
    [
      isDraft,
      session.cwd,
      session.hostId,
      mainProjectName,
      onSelectDraftGit,
      onCreateSessionInWorktree,
      onClose,
    ],
  );

  const handleSpawnInWorktree = useCallback(
    (wt: WorkspaceGitWorktreeEntry) => {
      onCreateSessionInWorktree(session.hostId, mainProjectName, {
        mode: "existing-worktree",
        worktreePath: wt.path,
        ...(wt.branch ? { worktreeBranch: wt.branch } : {}),
        isManagedWorktree: wt.isManaged,
      });
      onClose();
    },
    [session.hostId, mainProjectName, onCreateSessionInWorktree, onClose],
  );

  const handleConfirmNewWorktree = useCallback(
    (branchSlug: string, base: string) => {
      const cleanSlug = branchSlug.trim().replace(/\s+/g, "-");
      if (cleanSlug && validateWorktreeBranchName(cleanSlug)) return;
      const cfg: DraftGitConfig = {
        mode: "worktree",
        ...(base ? { baseBranch: base } : {}),
        ...(cleanSlug ? { branchName: cleanSlug } : {}),
      };
      if (isDraft) {
        onSelectDraftGit(cfg);
      } else {
        onCreateSessionInWorktree(session.hostId, mainProjectName, cfg);
      }
      onClose();
    },
    [
      isDraft,
      session.hostId,
      mainProjectName,
      onSelectDraftGit,
      onCreateSessionInWorktree,
      onClose,
    ],
  );

  const openCreateSubpage = useCallback(() => {
    setCreateBranchInput(
      trimmedQuery
        ? trimmedQuery.replace(/\s+/g, "-")
        : isDraft && session.draftGit?.mode === "worktree"
          ? (session.draftGit.branchName ?? "")
          : "",
    );
    setSelectedBaseBranch(defaultBaseBranch);
    setBaseSearch("");
    setPage("create-worktree");
  }, [trimmedQuery, isDraft, session.draftGit, defaultBaseBranch]);

  const currentWtBusyCount = useMemo(
    () =>
      !isDraft && isCurrentWorktree && session.cwd
        ? sessionStatsForPath(session.cwd).busyCount
        : 0,
    [isDraft, isCurrentWorktree, session.cwd, sessionStatsForPath],
  );

  const removeDisabledReason = hostOffline
    ? "离线"
    : isBusy || currentWtBusyCount > 0
      ? "运行中"
      : null;

  const canShowRemoveCurrent = Boolean(
    !isDraft &&
      isCurrentWorktree &&
      onRequestRemoveWorktree &&
      session.cwd,
  );

  // Build flat keyboard-selectable list for the main page
  const mainItems = useMemo<readonly MainActionItem[]>(() => {
    const items: MainActionItem[] = [];
    if (showMainRow) {
      items.push({ id: `${baseId}-main`, onSelect: handleSelectMain });
    }
    for (let i = 0; i < filteredWorktrees.length; i += 1) {
      const wt = filteredWorktrees[i]!;
      items.push({
        id: `${baseId}-wt-${i}`,
        onSelect: () => handleSelectWorktree(wt),
      });
    }
    if (showInlineCreate && !inlineCreateError) {
      items.push({
        id: `${baseId}-inline-create`,
        onSelect: () =>
          handleConfirmNewWorktree(inlineCreateSlug, defaultBaseBranch),
      });
    }
    items.push({
      id: `${baseId}-open-create`,
      disabled: hostOffline,
      onSelect: openCreateSubpage,
    });
    if (!isDraft && isCurrentWorktree && session.cwd) {
      const targetWt: WorkspaceGitWorktreeEntry = currentWtEntry ?? {
        path: session.cwd,
        branch: gitStatus?.branch || session.branch || "",
        detached: Boolean(gitStatus?.detached),
        isMain: false,
        isManaged: isCurrentManagedWorktree,
        pathExists: true,
      };
      items.push({
        id: `${baseId}-new-here`,
        disabled: hostOffline,
        onSelect: () => handleSpawnInWorktree(targetWt),
      });
    }
    if (canShowRemoveCurrent) {
      const targetWt: WorkspaceGitWorktreeEntry = currentWtEntry ?? {
        path: session.cwd,
        branch: gitStatus?.branch || session.branch || "",
        detached: Boolean(gitStatus?.detached),
        isMain: false,
        isManaged: isCurrentManagedWorktree,
        pathExists: true,
        dirtyCount: gitStatus?.dirtyCount,
      };
      items.push({
        id: `${baseId}-remove-current`,
        disabled: Boolean(removeDisabledReason),
        onSelect: () => {
          onClose();
          onRequestRemoveWorktree?.(targetWt);
        },
      });
    }
    return items;
  }, [
    baseId,
    showMainRow,
    handleSelectMain,
    filteredWorktrees,
    handleSelectWorktree,
    showInlineCreate,
    inlineCreateError,
    handleConfirmNewWorktree,
    inlineCreateSlug,
    defaultBaseBranch,
    hostOffline,
    openCreateSubpage,
    isDraft,
    isCurrentWorktree,
    session.cwd,
    session.branch,
    currentWtEntry,
    gitStatus?.branch,
    gitStatus?.detached,
    gitStatus?.dirtyCount,
    isCurrentManagedWorktree,
    handleSpawnInWorktree,
    canShowRemoveCurrent,
    removeDisabledReason,
    onClose,
    onRequestRemoveWorktree,
  ]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, page]);

  const clampedActiveIndex = useMemo(() => {
    if (mainItems.length === 0) return -1;
    if (
      activeIndex >= 0 &&
      activeIndex < mainItems.length &&
      !mainItems[activeIndex]?.disabled
    ) {
      return activeIndex;
    }
    return mainItems.findIndex((i) => !i.disabled);
  }, [mainItems, activeIndex]);

  const moveMainHighlight = useCallback(
    (delta: 1 | -1) => {
      if (mainItems.length === 0) return;
      const start = clampedActiveIndex < 0 ? 0 : clampedActiveIndex;
      for (let step = 1; step <= mainItems.length; step += 1) {
        const next =
          (start + delta * step + mainItems.length) % mainItems.length;
        if (!mainItems[next]?.disabled) {
          navByKeyRef.current = true;
          setActiveIndex(next);
          return;
        }
      }
    },
    [mainItems, clampedActiveIndex],
  );

  const handleMainKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (
      e.key === "ArrowDown" ||
      (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "n")
    ) {
      e.preventDefault();
      moveMainHighlight(1);
      return;
    }
    if (
      e.key === "ArrowUp" ||
      (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "p")
    ) {
      e.preventDefault();
      moveMainHighlight(-1);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const hit = mainItems[clampedActiveIndex];
      if (hit && !hit.disabled) hit.onSelect();
    }
  };

  // Create-worktree subpage filtering & validation
  const createBranchSlug = createBranchInput.trim().replace(/\s+/g, "-");
  const createBranchError = useMemo(
    () => (createBranchSlug ? validateWorktreeBranchName(createBranchSlug) : null),
    [createBranchSlug],
  );

  const filteredBaseBranches = useMemo(() => {
    const q = baseSearch.trim().toLowerCase();
    if (!q) return localBranches;
    return localBranches.filter((b) => b.name.toLowerCase().includes(q));
  }, [localBranches, baseSearch]);

  const handleCreateKeyDown = (
    e: ReactKeyboardEvent<HTMLInputElement>,
    source: "branch" | "base-search",
  ) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (
      source === "branch" &&
      e.key === "Backspace" &&
      !e.repeat &&
      e.currentTarget.value.length === 0
    ) {
      e.preventDefault();
      setPage("main");
      return;
    }
    if (
      e.key === "ArrowDown" ||
      (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "n")
    ) {
      e.preventDefault();
      if (filteredBaseBranches.length > 0) {
        const idx = filteredBaseBranches.findIndex(
          (b) => b.name === effectiveBaseBranch,
        );
        const nextIdx = idx < 0 ? 0 : (idx + 1) % filteredBaseBranches.length;
        const next = filteredBaseBranches[nextIdx];
        if (next) {
          navByKeyRef.current = true;
          setSelectedBaseBranch(next.name);
        }
      }
      return;
    }
    if (
      e.key === "ArrowUp" ||
      (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "p")
    ) {
      e.preventDefault();
      if (filteredBaseBranches.length > 0) {
        const idx = filteredBaseBranches.findIndex(
          (b) => b.name === effectiveBaseBranch,
        );
        const nextIdx =
          idx < 0
            ? filteredBaseBranches.length - 1
            : (idx - 1 + filteredBaseBranches.length) %
              filteredBaseBranches.length;
        const next = filteredBaseBranches[nextIdx];
        if (next) {
          navByKeyRef.current = true;
          setSelectedBaseBranch(next.name);
        }
      }
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const isModEnter = e.metaKey || e.ctrlKey;
      if (source === "base-search" && !isModEnter) {
        if (filteredBaseBranches.length > 0) {
          const picked =
            filteredBaseBranches.find((b) => b.name === effectiveBaseBranch) ??
            filteredBaseBranches[0]!;
          navByKeyRef.current = true;
          setSelectedBaseBranch(picked.name);
          createInputRef.current?.focus();
        }
        return;
      }
      if (!createBranchError && !hostOffline) {
        const targetBase =
          source === "base-search" &&
          filteredBaseBranches.length > 0 &&
          !filteredBaseBranches.some((b) => b.name === effectiveBaseBranch)
            ? filteredBaseBranches[0]!.name
            : effectiveBaseBranch;
        handleConfirmNewWorktree(createBranchInput, targetBase);
      }
    }
  };

  // Switch-project subpage filtering
  const filteredProjects = useMemo(() => {
    const q = projectQuery.trim().toLowerCase();
    if (!q) return switchableWorkspaces;
    return switchableWorkspaces.filter(
      (ws) =>
        ws.project.toLowerCase().includes(q) ||
        (ws.hostName?.toLowerCase().includes(q) ?? false),
    );
  }, [switchableWorkspaces, projectQuery]);

  const multiHost = useMemo(() => {
    const hostIds = new Set(switchableWorkspaces.map((w) => w.hostId));
    return hostIds.size > 1;
  }, [switchableWorkspaces]);

  const hasFilteredProjects = filteredProjects.length > 0;
  useEffect(() => {
    setProjectActiveIdx(hasFilteredProjects ? 0 : -1);
  }, [projectQuery, page, hasFilteredProjects]);

  const clampedProjectActiveIdx = useMemo(() => {
    if (filteredProjects.length === 0) {
      return onPickProjectFolder && projectActiveIdx === 0 ? 0 : -1;
    }
    if (
      onPickProjectFolder &&
      projectActiveIdx === filteredProjects.length
    ) {
      return filteredProjects.length;
    }
    if (projectActiveIdx < 0) return 0;
    return Math.min(projectActiveIdx, filteredProjects.length - 1);
  }, [filteredProjects.length, onPickProjectFolder, projectActiveIdx]);

  useEffect(() => {
    if (!navByKeyRef.current) return;
    navByKeyRef.current = false;
    const activeEl = popoverRef.current?.querySelector<HTMLElement>(
      '.gp-list [data-gp-active="true"]',
    );
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [clampedActiveIndex, clampedProjectActiveIdx, effectiveBaseBranch, page]);

  const handleProjectKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (
      e.key === "Backspace" &&
      !e.repeat &&
      e.currentTarget.value.length === 0
    ) {
      e.preventDefault();
      setPage("main");
      return;
    }
    const total =
      filteredProjects.length + (onPickProjectFolder ? 1 : 0);
    if (total === 0) return;
    if (
      e.key === "ArrowDown" ||
      (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "n")
    ) {
      e.preventDefault();
      navByKeyRef.current = true;
      setProjectActiveIdx(
        clampedProjectActiveIdx < 0
          ? 0
          : (clampedProjectActiveIdx + 1) % total,
      );
      return;
    }
    if (
      e.key === "ArrowUp" ||
      (e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === "p")
    ) {
      e.preventDefault();
      navByKeyRef.current = true;
      setProjectActiveIdx(
        clampedProjectActiveIdx < 0
          ? total - 1
          : (clampedProjectActiveIdx - 1 + total) % total,
      );
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (
        clampedProjectActiveIdx >= 0 &&
        clampedProjectActiveIdx < filteredProjects.length
      ) {
        const ws = filteredProjects[clampedProjectActiveIdx];
        if (ws) {
          onClose();
          if (ws.hostId !== session.hostId || ws.project !== session.project) {
            onSwitchDraftWorkspace?.(ws.hostId, ws.project);
          }
        }
      } else if (
        onPickProjectFolder &&
        clampedProjectActiveIdx === filteredProjects.length
      ) {
        onClose();
        onPickProjectFolder(host?.id ?? session.hostId);
      }
    }
  };

  const handleCopyClick = () => {
    if (!effectiveCwd) return;
    onCopyPath(effectiveCwd);
    setCopied(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      setCopied(false);
      copyTimerRef.current = null;
    }, 1400);
  };

  const canSwitchProjects = Boolean(
    isDraft &&
      (switchableWorkspaces.length > 1 || Boolean(onPickProjectFolder)),
  );
  const canOpenLocalDir = Boolean(!session.isRemote && effectiveCwd);
  const activeItemId = mainItems[clampedActiveIndex]?.id;
  const idIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    mainItems.forEach((item, idx) => map.set(item.id, idx));
    return map;
  }, [mainItems]);

  const placementClass =
    pos.resolvedPlacement === "up" ? "gp-popover--up" : "gp-popover--down";
  const popoverStyle = {
    left: pos.left,
    width: pos.width,
    maxHeight: pos.maxHeight,
    ...(pos.top !== undefined ? { top: pos.top } : {}),
    ...(pos.bottom !== undefined ? { bottom: pos.bottom } : {}),
  };

  const popoverNode = (
    <div
      ref={popoverRef}
      className={`gp-popover ${placementClass}`}
      style={popoverStyle}
      role="dialog"
      aria-label="选择工作区或 Worktree"
      data-testid="worktree-picker-popover"
      data-placement={pos.resolvedPlacement}
    >
      {page === "main" && (
        <>
          <div className="gp-search-bar">
            <Search size={13} className="gp-search-icon" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="text"
              autoFocus
              className="gp-search-input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleMainKeyDown}
              placeholder={
                canSwitchProjects
                  ? "搜索或新建 Worktree…"
                  : "搜索 Worktree、分支或输入名称新建…"
              }
              aria-label="搜索 Worktree、分支或输入名称新建"
              aria-activedescendant={activeItemId}
              spellCheck={false}
              autoComplete="off"
              data-testid="worktree-picker-search"
            />
            {loadingWorktrees && !worktreesResult && (
              <Loader2
                size={12}
                className="spin-icon gp-search-icon"
                aria-hidden="true"
              />
            )}
            {query && (
              <button
                type="button"
                className="gp-search-clear"
                onClick={() => {
                  setQuery("");
                  searchInputRef.current?.focus();
                }}
                aria-label="清除搜索"
                title="清除搜索"
              >
                <X size={12} />
              </button>
            )}
            {canSwitchProjects && (
              <button
                type="button"
                className="gp-header-pill"
                onClick={() => {
                  setProjectQuery("");
                  setPage("switch-project");
                }}
                title="切换项目仓库"
                data-testid="gp-switch-project-btn"
              >
                <span>切换项目</span>
                <ChevronRight size={10} />
              </button>
            )}
          </div>

          <div className="gp-list" role="listbox" aria-label="执行环境列表">
            {showMainRow && (
              <>
                <div className="gp-section-label">
                  <span>主仓</span>
                </div>
                {(() => {
                  const rowId = `${baseId}-main`;
                  const idx = idIndexMap.get(rowId) ?? -1;
                  const highlighted = idx === clampedActiveIndex;
                  return (
                    <button
                      id={rowId}
                      type="button"
                      role="option"
                      aria-selected={isMainSelected}
                      data-gp-active={highlighted ? "true" : undefined}
                      className={`gp-row ${isMainSelected ? "is-selected" : ""} ${highlighted ? "is-highlighted" : ""}`}
                      onMouseEnter={() => {
                        if (idx >= 0) setActiveIndex(idx);
                      }}
                      onClick={handleSelectMain}
                      title={
                        !isDraft && isCurrentWorktree
                          ? `在主仓新建会话 (${mainRepoRoot || mainProjectName})`
                          : mainRepoRoot || mainProjectName
                      }
                      data-testid="gp-row-local"
                    >
                      <span className="gp-row-icon">
                        <Folder size={13} />
                      </span>
                      <span className="gp-row-main">
                        <span className="gp-row-title">{mainProjectName}</span>
                        <span className="gp-row-sub mono">{mainBranch}</span>
                      </span>
                      <span className="gp-row-meta">
                        {mainStats.busyCount > 0 && (
                          <span
                            className="gp-busy-dot"
                            title={`主仓有 ${mainStats.busyCount} 个运行中会话`}
                            aria-label="主仓有运行中会话"
                          />
                        )}
                        {mainDirtyCount > 0 && (
                          <span
                            className="gp-tag gp-tag--dirty mono"
                            title={`未提交改动 ${mainDirtyCount} 处`}
                          >
                            +{mainDirtyCount}
                          </span>
                        )}
                        <span className="gp-tag">Local</span>
                        {isMainSelected && (
                          <Check size={13} className="gp-check" />
                        )}
                      </span>
                    </button>
                  );
                })()}
              </>
            )}

            {filteredWorktrees.length > 0 && (
              <>
                <div className="gp-section-label">
                  <span>已有 Worktree</span>
                  <span className="mono">{filteredWorktrees.length}</span>
                </div>
                {filteredWorktrees.map((wt, i) => {
                  const rowId = `${baseId}-wt-${i}`;
                  const idx = idIndexMap.get(rowId) ?? -1;
                  const highlighted = idx === clampedActiveIndex;
                  const wtStats = sessionStatsForPath(wt.path);
                  const isSelected = isDraft
                    ? draftMode === "existing-worktree" &&
                      sameWorkspacePath(session.draftGit?.worktreePath, wt.path)
                    : sameWorkspacePath(session.cwd, wt.path);
                  const label = wt.branch || pathBaseName(wt.path);
                  return (
                    <div key={wt.path} className="gp-row-wrap">
                      <button
                        id={rowId}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        data-gp-active={highlighted ? "true" : undefined}
                        className={`gp-row ${isSelected ? "is-selected" : ""} ${highlighted ? "is-highlighted" : ""}`}
                        onMouseEnter={() => {
                          if (idx >= 0) setActiveIndex(idx);
                        }}
                        onClick={() => handleSelectWorktree(wt)}
                        title={wt.path}
                        data-testid="gp-row-worktree"
                      >
                        <span className="gp-row-icon">
                          <GitFork size={13} />
                        </span>
                        <span className="gp-row-main">
                          <span className="gp-row-title mono">{label}</span>
                          {!wt.isMain && !wt.isManaged && (
                            <span
                              className="gp-tag gp-external-tag"
                              title={wt.path}
                              data-testid="gp-wt-external-tag"
                            >
                              外部
                            </span>
                          )}
                        </span>
                        <span className="gp-row-meta">
                          {wtStats.busyCount > 0 ? (
                            <span
                              className="gp-busy-dot"
                              title={`${wtStats.busyCount} 个运行中会话`}
                              aria-label="存在运行中会话"
                            />
                          ) : wtStats.activeCount > 0 ? (
                            <span
                              className="gp-tag mono"
                              title={`${wtStats.activeCount} 个活跃会话`}
                            >
                              {wtStats.activeCount}
                            </span>
                          ) : null}
                          {(wt.dirtyCount ?? 0) > 0 && (
                            <span
                              className="gp-tag gp-tag--dirty mono"
                              title={`未提交改动 ${wt.dirtyCount} 处`}
                            >
                              +{wt.dirtyCount}
                            </span>
                          )}
                          {isSelected && (
                            <Check size={13} className="gp-check" />
                          )}
                        </span>
                      </button>
                      {!isDraft && !hostOffline && (
                        <button
                          type="button"
                          className="gp-row-hover-action"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleSpawnInWorktree(wt);
                          }}
                          aria-label="在此 Worktree 新建会话"
                          title="在此 Worktree 新建会话"
                        >
                          <Plus size={12} />
                        </button>
                      )}
                    </div>
                  );
                })}
              </>
            )}

            {showInlineCreate && (
              <>
                <div className="gp-section-label">
                  <span>快速新建</span>
                </div>
                {inlineCreateError ? (
                  <button
                    type="button"
                    className="gp-row"
                    disabled
                    data-testid="gp-row-inline-create-invalid"
                  >
                    <span className="gp-row-icon">
                      <AlertCircle size={13} />
                    </span>
                    <span className="gp-row-main">
                      <span className="gp-row-title">{inlineCreateError}</span>
                    </span>
                  </button>
                ) : (
                  (() => {
                    const rowId = `${baseId}-inline-create`;
                    const idx = idIndexMap.get(rowId) ?? -1;
                    const highlighted = idx === clampedActiveIndex;
                    return (
                      <button
                        id={rowId}
                        type="button"
                        role="option"
                        aria-selected={false}
                        data-gp-active={highlighted ? "true" : undefined}
                        className={`gp-row is-accent ${highlighted ? "is-highlighted" : ""}`}
                        onMouseEnter={() => {
                          if (idx >= 0) setActiveIndex(idx);
                        }}
                        onClick={() =>
                          handleConfirmNewWorktree(
                            inlineCreateSlug,
                            defaultBaseBranch,
                          )
                        }
                        title={`新建 Worktree "${inlineCreateSlug}"（基于 ${defaultBaseBranch}）`}
                        data-testid="gp-row-inline-create"
                      >
                        <span className="gp-row-icon">
                          <Plus size={13} />
                        </span>
                        <span className="gp-row-main gp-row-main--stack">
                          <span className="gp-row-title">
                            新建 Worktree &ldquo;{inlineCreateSlug}&rdquo;
                          </span>
                          <span className="gp-row-sub mono">
                            基于 {defaultBaseBranch}
                          </span>
                        </span>
                        <span className="gp-row-meta">
                          <span className="gp-kbd-hint mono">↵</span>
                        </span>
                      </button>
                    );
                  })()
                )}
              </>
            )}

            {!showMainRow &&
              filteredWorktrees.length === 0 &&
              !showInlineCreate && (
                <div className="gp-empty">
                  {loadingWorktrees ? "正在加载 Worktree…" : "无匹配项"}
                </div>
              )}
          </div>

          <div className="gp-divider" />

          <div className="gp-footer">
            {(() => {
              const rowId = `${baseId}-open-create`;
              const idx = idIndexMap.get(rowId) ?? -1;
              const highlighted = idx === clampedActiveIndex;
              const isNewWtSelected = isDraft && draftMode === "worktree";
              return (
                <button
                  id={rowId}
                  type="button"
                  className={`gp-row ${isNewWtSelected ? "is-selected" : ""} ${highlighted ? "is-highlighted" : ""}`}
                  disabled={hostOffline}
                  onMouseEnter={() => {
                    if (idx >= 0) setActiveIndex(idx);
                  }}
                  onClick={openCreateSubpage}
                  data-testid="gp-action-create-worktree"
                >
                  <span className="gp-row-icon">
                    <GitFork size={13} />
                  </span>
                  <span className="gp-row-main">
                    <span className="gp-row-title">新建隔离 Worktree…</span>
                    {isNewWtSelected && session.draftGit?.branchName && (
                      <span className="gp-row-sub mono">
                        {session.draftGit.branchName}
                      </span>
                    )}
                  </span>
                  <span className="gp-row-meta">
                    {isNewWtSelected ? (
                      <Check size={13} className="gp-check" />
                    ) : (
                      <ChevronRight size={12} />
                    )}
                  </span>
                </button>
              );
            })()}

            {!isDraft && isCurrentWorktree && session.cwd && (() => {
              const rowId = `${baseId}-new-here`;
              const idx = idIndexMap.get(rowId) ?? -1;
              const highlighted = idx === clampedActiveIndex;
              const targetWt: WorkspaceGitWorktreeEntry = currentWtEntry ?? {
                path: session.cwd,
                branch: gitStatus?.branch || session.branch || "",
                detached: Boolean(gitStatus?.detached),
                isMain: false,
                isManaged: isCurrentManagedWorktree,
                pathExists: true,
              };
              return (
                <button
                  id={rowId}
                  type="button"
                  className={`gp-row ${highlighted ? "is-highlighted" : ""}`}
                  disabled={hostOffline}
                  onMouseEnter={() => {
                    if (idx >= 0) setActiveIndex(idx);
                  }}
                  onClick={() => handleSpawnInWorktree(targetWt)}
                  data-testid="gp-action-new-in-worktree"
                >
                  <span className="gp-row-icon">
                    <Plus size={13} />
                  </span>
                  <span className="gp-row-main">
                    <span className="gp-row-title">在此 Worktree 新建会话</span>
                  </span>
                </button>
              );
            })()}

            {canShowRemoveCurrent && (() => {
              const rowId = `${baseId}-remove-current`;
              const idx = idIndexMap.get(rowId) ?? -1;
              const highlighted = idx === clampedActiveIndex;
              const targetWt: WorkspaceGitWorktreeEntry = currentWtEntry ?? {
                path: session.cwd,
                branch: gitStatus?.branch || session.branch || "",
                detached: Boolean(gitStatus?.detached),
                isMain: false,
                isManaged: isCurrentManagedWorktree,
                pathExists: true,
                dirtyCount: gitStatus?.dirtyCount,
              };
              return (
                <button
                  id={rowId}
                  type="button"
                  className={`gp-row is-danger ${highlighted ? "is-highlighted" : ""}`}
                  disabled={Boolean(removeDisabledReason)}
                  onMouseEnter={() => {
                    if (idx >= 0 && !removeDisabledReason) setActiveIndex(idx);
                  }}
                  onClick={() => {
                    onClose();
                    onRequestRemoveWorktree?.(targetWt);
                  }}
                  data-testid="thread-ws-remove-worktree-btn"
                >
                  <span className="gp-row-icon">
                    <Trash2 size={13} />
                  </span>
                  <span className="gp-row-main">
                    <span className="gp-row-title">
                      {isCurrentManagedWorktree
                        ? "清理此 Worktree…"
                        : "移除此 Worktree…"}
                    </span>
                  </span>
                  {removeDisabledReason && (
                    <span className="gp-row-meta">{removeDisabledReason}</span>
                  )}
                </button>
              );
            })()}
          </div>

          {!isDraft &&
            Array.isArray(session.additionalDirectories) &&
            session.additionalDirectories.length > 0 && (
              <>
                <div className="gp-divider" />
                <div
                  className="gp-extra-dirs"
                  data-testid="worktree-popover-extra-dirs"
                >
                  <div className="gp-section-label">
                    <span>
                      附加参考目录（只读 · {session.additionalDirectories.length}）
                    </span>
                  </div>
                  <div className="gp-extra-dirs-list">
                    {session.additionalDirectories.map((dir) =>
                      onBrowseDirectory ? (
                        <button
                          key={dir}
                          type="button"
                          className="gp-extra-dir-row clickable"
                          title={`在文件面板中浏览 ${dir}`}
                          onClick={() => {
                            onBrowseDirectory(dir);
                            onClose();
                          }}
                          data-testid="worktree-popover-extra-dir-btn"
                          data-dir-path={dir}
                        >
                          <FolderPlus
                            size={11}
                            className="gp-extra-dir-icon"
                            aria-hidden="true"
                          />
                          <span className="gp-extra-dir-path mono">{dir}</span>
                        </button>
                      ) : (
                        <div key={dir} className="gp-extra-dir-row" title={dir}>
                          <FolderPlus
                            size={11}
                            className="gp-extra-dir-icon"
                            aria-hidden="true"
                          />
                          <span className="gp-extra-dir-path mono">{dir}</span>
                        </div>
                      ),
                    )}
                  </div>
                </div>
              </>
            )}

          <div className="gp-footer-strip">
            {effectiveCwd && (
              <button
                type="button"
                className={`gp-util-btn ${copied ? "is-copied" : ""}`}
                onClick={handleCopyClick}
                title={effectiveCwd}
                aria-label={copied ? "已复制路径" : "复制路径"}
              >
                {copied ? <Check size={11} /> : <Copy size={11} />}
                <span>{copied ? "已复制" : "复制路径"}</span>
              </button>
            )}
            {canOpenLocalDir && (
              <button
                type="button"
                className="gp-util-btn"
                onClick={() => {
                  onOpenDir(effectiveCwd);
                  onClose();
                }}
                title="在文件管理器中打开目录"
                aria-label="打开目录"
              >
                <FolderOpen size={11} />
                <span>打开目录</span>
              </button>
            )}
            <span className="gp-util-spacer" />
            {onOpenSettings && (
              <button
                type="button"
                className="gp-util-btn"
                onClick={() => {
                  onClose();
                  onOpenSettings();
                }}
                title="管理工作区"
                aria-label="管理工作区"
                data-testid="thread-ws-manage-workspaces"
              >
                <SlidersHorizontal size={11} />
                <span>管理工作区…</span>
              </button>
            )}
          </div>
        </>
      )}

      {page === "create-worktree" && (
        <div className="gp-subpage" data-testid="worktree-create-subpage">
          <div className="gp-subpage-head">
            <button
              type="button"
              className="gp-subpage-back"
              onClick={() => setPage("main")}
              aria-label="返回"
              title="返回 (Backspace)"
            >
              <ArrowLeft size={13} />
              <span>新建隔离 Worktree</span>
            </button>
            <kbd className="kbd mono" title="输入为空时按 Backspace 返回">
              ⌫
            </kbd>
          </div>
          <div className="gp-subpage-body">
            <div className="gp-field">
              <div className="gp-field-head">
                <label
                  htmlFor={`${baseId}-branch-input`}
                  className="gp-field-label"
                >
                  分支名（可选）
                </label>
              </div>
              <input
                id={`${baseId}-branch-input`}
                ref={createInputRef}
                type="text"
                autoFocus
                className={`gp-input mono ${createBranchError ? "is-invalid" : ""}`}
                value={createBranchInput}
                onChange={(e) => setCreateBranchInput(e.target.value)}
                onKeyDown={(e) => handleCreateKeyDown(e, "branch")}
                placeholder="留空自动生成，如 feat/login"
                spellCheck={false}
                autoComplete="off"
                data-testid="gp-create-branch-input"
              />
              {createBranchError && (
                <div className="gp-error" role="alert">
                  <AlertCircle size={12} className="gp-error-icon" />
                  <span className="gp-error-text">{createBranchError}</span>
                </div>
              )}
            </div>

            <div className="gp-field">
              <div className="gp-field-head">
                <span className="gp-field-label">基准分支</span>
                <span
                  className="gp-kbd-hint gp-field-value mono"
                  title={effectiveBaseBranch}
                >
                  {effectiveBaseBranch}
                </span>
              </div>
              <div className="gp-base-box">
                {localBranches.length > 5 && (
                  <div className="gp-base-search">
                    <Search
                      size={11}
                      className="gp-search-icon"
                      aria-hidden="true"
                    />
                    <input
                      type="text"
                      className="gp-search-input"
                      value={baseSearch}
                      onChange={(e) => setBaseSearch(e.target.value)}
                      onKeyDown={(e) => handleCreateKeyDown(e, "base-search")}
                      placeholder="筛选基准分支…"
                      aria-label="筛选基准分支"
                      spellCheck={false}
                      autoComplete="off"
                    />
                  </div>
                )}
                <div
                  className="gp-list gp-list--compact"
                  role="listbox"
                  aria-label="基准分支列表"
                >
                  {filteredBaseBranches.length > 0 ? (
                    filteredBaseBranches.map((b) => {
                      const isSel = b.name === effectiveBaseBranch;
                      return (
                        <button
                          key={b.name}
                          type="button"
                          role="option"
                          aria-selected={isSel}
                          data-gp-active={isSel ? "true" : undefined}
                          className={`gp-row ${isSel ? "is-selected" : ""}`}
                          onClick={() => setSelectedBaseBranch(b.name)}
                          title={b.name}
                        >
                          <span className="gp-row-icon">
                            <GitBranch size={12} />
                          </span>
                          <span className="gp-row-main">
                            <span className="gp-row-title mono">{b.name}</span>
                          </span>
                          <span className="gp-row-meta">
                            {b.current && <span className="gp-tag">当前</span>}
                            {isSel && <Check size={12} className="gp-check" />}
                          </span>
                        </button>
                      );
                    })
                  ) : (
                    <div className="gp-empty">无匹配分支</div>
                  )}
                </div>
              </div>
            </div>

            <div
              className="gp-path-preview mono"
              title={`~/.metis/worktrees/${sanitizeRepoSlug(mainProjectName)}/${createBranchSlug || "<auto>"}`}
            >
              ~/.metis/worktrees/{sanitizeRepoSlug(mainProjectName)}/
              {createBranchSlug || "<auto>"}
            </div>

            <button
              type="button"
              className="btn-primary gp-confirm-btn"
              disabled={hostOffline || Boolean(createBranchError)}
              onClick={() =>
                handleConfirmNewWorktree(createBranchInput, effectiveBaseBranch)
              }
              data-testid="gp-confirm-create-worktree"
            >
              <GitFork size={13} />
              <span>
                {isDraft ? "确认使用新 Worktree" : "以新 Worktree 创建会话"}
              </span>
            </button>
          </div>
        </div>
      )}

      {page === "switch-project" && (
        <div className="gp-subpage" data-testid="worktree-switch-project-subpage">
          <div className="gp-subpage-head">
            <button
              type="button"
              className="gp-subpage-back"
              onClick={() => setPage("main")}
              aria-label="返回"
              title="返回 (Backspace)"
            >
              <ArrowLeft size={13} />
              <span>切换项目</span>
            </button>
            <kbd className="kbd mono" title="输入为空时按 Backspace 返回">
              ⌫
            </kbd>
          </div>
          <div className="gp-search-bar">
            <Search size={13} className="gp-search-icon" aria-hidden="true" />
            <input
              ref={projectSearchRef}
              type="text"
              autoFocus
              className="gp-search-input"
              value={projectQuery}
              onChange={(e) => setProjectQuery(e.target.value)}
              onKeyDown={handleProjectKeyDown}
              placeholder="搜索项目…"
              aria-label="搜索项目"
              spellCheck={false}
              autoComplete="off"
            />
          </div>
          <div className="gp-list" role="listbox" aria-label="可切换项目列表">
            {filteredProjects.map((ws, idx) => {
              const isCur =
                ws.hostId === session.hostId && ws.project === session.project;
              return (
                <button
                  key={`${ws.hostId}:${ws.project}`}
                  type="button"
                  role="option"
                  aria-selected={isCur}
                  data-gp-active={
                    idx === clampedProjectActiveIdx ? "true" : undefined
                  }
                  className={`gp-row ${isCur ? "is-selected" : ""} ${idx === clampedProjectActiveIdx ? "is-highlighted" : ""}`}
                  onMouseEnter={() => setProjectActiveIdx(idx)}
                  onClick={() => {
                    onClose();
                    if (!isCur) {
                      onSwitchDraftWorkspace?.(ws.hostId, ws.project);
                    }
                  }}
                  title={ws.cwd || ws.project}
                >
                  <span className="gp-row-icon">
                    <Folder size={13} />
                  </span>
                  <span className="gp-row-main">
                    <span className="gp-row-title">{ws.project}</span>
                  </span>
                  <span className="gp-row-meta">
                    {(multiHost || ws.isLocalHost === false) && ws.hostName && (
                      <span
                        className="gp-tag gp-tag--host"
                        title={ws.hostName}
                      >
                        {ws.hostName}
                      </span>
                    )}
                    {isCur && <Check size={13} className="gp-check" />}
                  </span>
                </button>
              );
            })}
            {filteredProjects.length === 0 && (
              <div className="gp-empty">无匹配项目</div>
            )}
          </div>
          {onPickProjectFolder && (
            <>
              <div className="gp-divider" />
              <div className="gp-footer">
                <button
                  type="button"
                  className={`gp-row ${clampedProjectActiveIdx === filteredProjects.length ? "is-highlighted" : ""}`}
                  onMouseEnter={() =>
                    setProjectActiveIdx(filteredProjects.length)
                  }
                  onClick={() => {
                    onClose();
                    onPickProjectFolder(host?.id ?? session.hostId);
                  }}
                >
                  <span className="gp-row-icon">
                    <FolderPlus size={13} />
                  </span>
                  <span className="gp-row-main">
                    <span className="gp-row-title">添加项目文件夹…</span>
                  </span>
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );

  return typeof document !== "undefined"
    ? createPortal(popoverNode, document.body)
    : popoverNode;
}
