import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Folder,
  FolderMinus,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitFork,
  Loader2,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import {
  normalizeWorkspacePath,
  openLocalDirectory,
  pathBaseName,
  sameWorkspacePath,
  workspaceGitKey,
} from "../bridge/path-utils";
import { writeClipboardText } from "../bridge/snapshot-utils";
import type {
  DesktopSnapshot,
  DraftGitConfig,
  HostNode,
  SessionItem,
  WorkspaceEntry,
  WorkspaceGitStatus,
  WorkspaceGitWorktreeEntry,
  WorkspaceGitWorktreesResult,
} from "../bridge/types";
import { RemoteDirModal } from "./RemoteDirModal";
import {
  computeWorkspaceSessionStats,
  isBusySessionStatus,
  WorkspaceRemoveConfirmModal,
  type WorkspaceRemoveModalState,
  type WorkspaceSessionStats,
} from "./WorkspaceRemoveConfirmModal";
import { WorktreeCreateModal } from "./WorktreeCreateModal";
import {
  WorktreeRemoveConfirmModal,
  type WorktreeRemoveConfirmModalProps,
} from "./WorktreeRemoveConfirmModal";

export interface WorkspaceSettingsSectionProps {
  readonly snapshot: DesktopSnapshot;
  readonly onSubModalOpenChange?: (open: boolean) => void;
  readonly onCloseSettings?: () => void;
}

type BulkMode = "missing" | "empty" | "clean-worktrees";

interface InlineFeedback {
  readonly id: string;
  readonly tone: "info" | "warn" | "error";
  readonly message: string;
  readonly undo?: {
    readonly hostId: string;
    readonly cwd: string;
    readonly project: string;
  };
}

interface WorktreeSessionStats {
  readonly busySessions: readonly SessionItem[];
  readonly activeIdleSessions: readonly SessionItem[];
  readonly archivedCount: number;
  readonly activeCount: number;
}

interface NestedWorktreeRow {
  readonly key: string;
  readonly host: HostNode;
  readonly parentEntry: WorkspaceEntry;
  readonly repoRoot: string;
  readonly repoName: string;
  readonly entry: WorkspaceGitWorktreeEntry;
  readonly displayBranch: string;
  readonly provenance: "main" | "managed" | "external";
  readonly isMissing: boolean;
  readonly dirtyCount: number | undefined;
  readonly stats: WorktreeSessionStats;
  readonly isIdleCleanManaged: boolean;
  readonly isMissingManaged: boolean;
}

interface EnrichedWorkspaceCard {
  readonly key: string;
  readonly host: HostNode;
  readonly entry: WorkspaceEntry;
  readonly stats: WorkspaceSessionStats;
  readonly isMissing: boolean;
  readonly isOffline: boolean;
  readonly isGitRepo: boolean;
  readonly worktreesResult?: WorkspaceGitWorktreesResult;
  readonly worktreeRows: readonly NestedWorktreeRow[];
  readonly managedCount: number;
  readonly externalCount: number;
  readonly linkedCount: number;
  readonly linkedActiveSessionCount: number;
  readonly totalActiveSessionCount: number;
  readonly totalBusySessionCount: number;
  readonly hasLinkedWarning: boolean;
}

interface WorktreeRemoveTarget {
  readonly key: string;
  readonly hostId: string;
  readonly hostName: string;
  readonly worktreePath: string;
  readonly repoRoot: string;
  readonly branch?: string;
  readonly displayBranch: string;
  readonly isManaged: boolean;
  readonly dirtyCount?: number;
}

interface WorktreeCreateTarget {
  readonly cardKey: string;
  readonly hostId: string;
  readonly hostName: string;
  readonly isLocalHost: boolean;
  readonly repoName: string;
  readonly repoCwd: string;
}

type PickDirectoryCapableWindow = {
  readonly metisDesktop?: {
    readonly workspaces?: {
      readonly pickDirectory?: () => Promise<
        string | { readonly path?: string } | null | undefined
      >;
    };
  };
};

function formatWorktreeName(entry: WorkspaceGitWorktreeEntry): string {
  const branch = entry.branch.trim();
  if (branch) return branch;
  if (entry.detached) return "Detached HEAD";
  return pathBaseName(entry.path) || entry.path;
}

function lookupRepoWorktrees(
  worktreesByRepo: Readonly<Record<string, WorkspaceGitWorktreesResult>>,
  hostId: string,
  cwd: string,
): WorkspaceGitWorktreesResult | undefined {
  const trimmed = cwd.trim();
  if (!hostId || !trimmed) return undefined;
  const direct = worktreesByRepo[workspaceGitKey(hostId, trimmed)];
  if (direct) return direct;
  const prefix = `${hostId}::`;
  for (const [key, bucket] of Object.entries(worktreesByRepo)) {
    if (!key.startsWith(prefix)) continue;
    if (sameWorkspacePath(bucket.repoRoot, trimmed)) {
      return bucket;
    }
  }
  return undefined;
}

function lookupCachedGitStatus(
  gitStatusByCwd: Record<string, WorkspaceGitStatus>,
  hostId: string,
  cwd: string,
): WorkspaceGitStatus | undefined {
  if (!hostId || !cwd.trim()) return undefined;
  return (
    gitStatusByCwd[workspaceGitKey(hostId, cwd)] ??
    gitStatusByCwd[`${hostId}::${cwd}`]
  );
}

function computeWorktreeSessionStats(
  sessions: readonly SessionItem[],
  hostId: string,
  worktreePath: string,
): WorktreeSessionStats {
  const normalizedTarget = normalizeWorkspacePath(worktreePath);
  const busySessions: SessionItem[] = [];
  const activeIdleSessions: SessionItem[] = [];
  let archivedCount = 0;

  if (normalizedTarget) {
    for (const s of sessions) {
      if (s.isDraft) continue;
      if (s.hostId !== hostId || !s.cwd) continue;
      if (!sameWorkspacePath(s.cwd, worktreePath)) continue;
      if (s.archived) {
        archivedCount += 1;
      } else if (isBusySessionStatus(s.status)) {
        busySessions.push(s);
      } else {
        activeIdleSessions.push(s);
      }
    }
  }

  return {
    busySessions,
    activeIdleSessions,
    archivedCount,
    activeCount: busySessions.length + activeIdleSessions.length,
  };
}

function provenanceRank(p: NestedWorktreeRow["provenance"]): number {
  if (p === "main") return 0;
  if (p === "managed") return 1;
  return 2;
}

export function WorkspaceSettingsSection({
  snapshot,
  onSubModalOpenChange,
  onCloseSettings,
}: WorkspaceSettingsSectionProps) {
  const { bridge } = useMetisBridge();
  const [checking, setChecking] = useState(false);
  const [worktreesLoading, setWorktreesLoading] = useState(false);
  const [addingWorkspace, setAddingWorkspace] = useState(false);
  const [addPopoverOpen, setAddPopoverOpen] = useState(false);
  const [addHostId, setAddHostId] = useState("");
  const [remotePathInput, setRemotePathInput] = useState("");
  const [remoteDirHost, setRemoteDirHost] = useState<HostNode | null>(null);
  const [expandedOverrides, setExpandedOverrides] = useState<
    Record<string, boolean>
  >({});
  const [removingKey, setRemovingKey] = useState<string | null>(null);
  const [confirmModal, setConfirmModal] =
    useState<WorkspaceRemoveModalState | null>(null);
  const [bulkMode, setBulkMode] = useState<BulkMode | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [feedback, setFeedback] = useState<InlineFeedback | null>(null);
  const [worktreeCreateTarget, setWorktreeCreateTarget] =
    useState<WorktreeCreateTarget | null>(null);
  const [worktreeRemoveTarget, setWorktreeRemoveTarget] =
    useState<WorktreeRemoveTarget | null>(null);
  const [removingWtKey, setRemovingWtKey] = useState<string | null>(null);
  const [copiedWtKey, setCopiedWtKey] = useState<string | null>(null);

  const checkedOnlineHostsRef = useRef<Set<string>>(new Set());
  const feedbackTimerRef = useRef<number | null>(null);
  const copiedTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const worktreeFetchSeqRef = useRef(0);
  const addPopoverRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    onSubModalOpenChange?.(
      Boolean(
        confirmModal ||
          worktreeRemoveTarget ||
          worktreeCreateTarget ||
          remoteDirHost ||
          addPopoverOpen,
      ),
    );
  }, [
    confirmModal,
    worktreeRemoveTarget,
    worktreeCreateTarget,
    remoteDirHost,
    addPopoverOpen,
    onSubModalOpenChange,
  ]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      onSubModalOpenChange?.(false);
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
      }
      if (copiedTimerRef.current !== null) {
        window.clearTimeout(copiedTimerRef.current);
      }
    };
  }, [onSubModalOpenChange]);

  // Close add-workspace popover on outside click or IME-safe Escape
  useEffect(() => {
    if (!addPopoverOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        addPopoverRef.current &&
        !addPopoverRef.current.contains(e.target as Node)
      ) {
        setAddPopoverOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (remoteDirHost) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        setAddPopoverOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [addPopoverOpen, remoteDirHost]);

  const showFeedback = useCallback(
    (next: Omit<InlineFeedback, "id">, autoHideMs = 6000) => {
      if (feedbackTimerRef.current !== null) {
        window.clearTimeout(feedbackTimerRef.current);
        feedbackTimerRef.current = null;
      }
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      setFeedback({ ...next, id });
      if (autoHideMs > 0) {
        feedbackTimerRef.current = window.setTimeout(() => {
          setFeedback((cur) => (cur?.id === id ? null : cur));
          feedbackTimerRef.current = null;
        }, autoHideMs);
      }
    },
    [],
  );

  const hiddenSet = useMemo(
    () => new Set(snapshot.hiddenHostIds),
    [snapshot.hiddenHostIds],
  );
  const visibleHosts = useMemo(
    () =>
      snapshot.hosts.filter(
        (h) => !hiddenSet.has(h.id) && h.lifecycle !== "hidden",
      ),
    [snapshot.hosts, hiddenSet],
  );
  const onlineHosts = useMemo(
    () => visibleHosts.filter((h) => h.status === "online"),
    [visibleHosts],
  );
  const onlineHostIds = useMemo(
    () => onlineHosts.map((h) => h.id),
    [onlineHosts],
  );
  const onlineHostSig = onlineHostIds.join("|");

  const selectedAddHost = useMemo(() => {
    const matched = onlineHosts.find((h) => h.id === addHostId);
    if (matched) return matched;
    return onlineHosts.find((h) => h.isLocal) ?? onlineHosts[0] ?? null;
  }, [onlineHosts, addHostId]);

  const refreshHostWorktrees = useCallback(
    async (
      targetHostIds: readonly string[],
      opts?: { readonly refresh?: boolean; readonly sourceSnapshot?: DesktopSnapshot },
    ) => {
      if (targetHostIds.length === 0) return;
      const fetchSeq = ++worktreeFetchSeqRef.current;
      setWorktreesLoading(true);
      try {
        const snap = opts?.sourceSnapshot ?? (await bridge.getSnapshot());
        if (!mountedRef.current) return;

        const targetSet = new Set(targetHostIds);
        const hiddenIds = new Set(snap.hiddenHostIds);
        const onlineTargetHosts = snap.hosts.filter(
          (h) =>
            targetSet.has(h.id) &&
            !hiddenIds.has(h.id) &&
            h.lifecycle !== "hidden" &&
            h.status === "online",
        );

        const queries: Array<{ readonly hostId: string; readonly cwd: string }> =
          [];
        const seenQueryKey = new Set<string>();
        for (const host of onlineTargetHosts) {
          for (const entry of host.workspaceEntries ?? []) {
            const cwd = entry.cwd?.trim();
            if (!cwd) continue;
            if (entry.isGitRepo === false || entry.pathExists === false) {
              continue;
            }
            if (entry.isManagedWorktree === true) continue;
            if (
              entry.isWorktree === true &&
              entry.mainRepoRoot &&
              (host.workspaceEntries ?? []).some(
                (other) =>
                  other.id !== entry.id &&
                  sameWorkspacePath(other.cwd, entry.mainRepoRoot),
              )
            ) {
              continue;
            }
            const qKey = workspaceGitKey(host.id, cwd);
            if (seenQueryKey.has(qKey)) continue;
            seenQueryKey.add(qKey);
            queries.push({ hostId: host.id, cwd });
          }
        }

        await Promise.allSettled(
          queries.map((q) =>
            bridge.listWorkspaceWorktrees(q.hostId, q.cwd, {
              includeStatus: true,
              ...(opts?.refresh ? { refresh: true } : {}),
            }),
          ),
        );
      } finally {
        if (mountedRef.current && fetchSeq === worktreeFetchSeqRef.current) {
          setWorktreesLoading(false);
        }
      }
    },
    [bridge],
  );

  const runPathCheck = useCallback(
    async (hostIds: readonly string[], forceRefresh = false) => {
      if (hostIds.length === 0) return;
      setChecking(true);
      try {
        await Promise.allSettled(
          hostIds.map((id) => bridge.checkWorkspacePaths(id)),
        );
        const latestSnapshot = await bridge.getSnapshot();
        await refreshHostWorktrees(hostIds, {
          refresh: forceRefresh,
          sourceSnapshot: latestSnapshot,
        });
      } finally {
        if (mountedRef.current) {
          setChecking(false);
        }
      }
    },
    [bridge, refreshHostWorktrees],
  );

  // Auto-check online hosts once on entering the Workspaces tab
  useEffect(() => {
    const currentOnline = new Set(onlineHostIds);
    for (const prevId of Array.from(checkedOnlineHostsRef.current)) {
      if (!currentOnline.has(prevId)) {
        checkedOnlineHostsRef.current.delete(prevId);
      }
    }
    const toCheck = onlineHostIds.filter(
      (id) => !checkedOnlineHostsRef.current.has(id),
    );
    if (toCheck.length === 0) return;
    for (const id of toCheck) checkedOnlineHostsRef.current.add(id);
    void runPathCheck(toCheck, false);
  }, [onlineHostSig, onlineHostIds, runPathCheck]);

  // Build unified parent workspace cards + nested worktrees directly from snapshot.worktreesByRepo
  const groups = useMemo(() => {
    return visibleHosts.map((host) => {
      const allEntries = host.workspaceEntries ?? [];
      const hostPrefix = `${host.id}::`;
      const hostBuckets = Object.entries(snapshot.worktreesByRepo)
        .filter(([k]) => k.startsWith(hostPrefix))
        .map(([, v]) => v);

      const parentEntries = allEntries.filter((entry) => {
        if (entry.isManagedWorktree === true) return false;
        if (entry.isWorktree === true) {
          const mainRoot = entry.mainRepoRoot?.trim();
          if (
            mainRoot &&
            allEntries.some(
              (other) =>
                other.id !== entry.id && sameWorkspacePath(other.cwd, mainRoot),
            )
          ) {
            return false;
          }
          // Also deduplicate if snapshot.worktreesByRepo already nests this worktree under a registered main repo
          const matchedBucket = hostBuckets.find((bucket) =>
            bucket.worktrees.some(
              (w) => !w.isMain && sameWorkspacePath(w.path, entry.cwd),
            ),
          );
          if (
            matchedBucket &&
            allEntries.some(
              (other) =>
                other.id !== entry.id &&
                sameWorkspacePath(other.cwd, matchedBucket.repoRoot),
            )
          ) {
            return false;
          }
        }
        return true;
      });

      const cards: EnrichedWorkspaceCard[] = parentEntries.map((entry) => {
        const stats = computeWorkspaceSessionStats(
          snapshot.sessions,
          snapshot.draftSession,
          host.id,
          { workspaceId: entry.id, cwd: entry.cwd, project: entry.project },
        );
        const isMissing = host.status === "online" && entry.pathExists === false;
        const isOffline = host.status === "offline";
        const worktreesResult = lookupRepoWorktrees(
          snapshot.worktreesByRepo,
          host.id,
          entry.cwd,
        );
        const cachedMainGit = lookupCachedGitStatus(
          snapshot.gitStatusByCwd,
          host.id,
          entry.cwd,
        );
        const isGitRepo =
          entry.isGitRepo === true ||
          Boolean(worktreesResult) ||
          cachedMainGit?.isGitRepo === true;

        const repoRoot = worktreesResult?.repoRoot?.trim() || entry.cwd;
        const seenWt = new Set<string>();
        const wtRows: NestedWorktreeRow[] = [];

        if (worktreesResult) {
          for (const wt of worktreesResult.worktrees) {
            const normWt = normalizeWorkspacePath(wt.path);
            if (!normWt || seenWt.has(normWt)) continue;
            seenWt.add(normWt);

            const cachedWtGit = lookupCachedGitStatus(
              snapshot.gitStatusByCwd,
              host.id,
              wt.path,
            );
            const dirtyCount =
              typeof wt.dirtyCount === "number"
                ? wt.dirtyCount
                : typeof cachedWtGit?.dirtyCount === "number"
                  ? cachedWtGit.dirtyCount
                  : undefined;
            const wtStats = computeWorktreeSessionStats(
              snapshot.sessions,
              host.id,
              wt.path,
            );
            const wtMissing = !wt.pathExists || Boolean(wt.prunable);
            const provenance: NestedWorktreeRow["provenance"] = wt.isMain
              ? "main"
              : wt.isManaged
                ? "managed"
                : "external";

            wtRows.push({
              key: `${host.id}::${normWt}`,
              host,
              parentEntry: entry,
              repoRoot,
              repoName: entry.project,
              entry: wt,
              displayBranch: formatWorktreeName(wt),
              provenance,
              isMissing: wtMissing,
              dirtyCount,
              stats: wtStats,
              isIdleCleanManaged:
                !wt.isMain &&
                wt.isManaged === true &&
                !wtMissing &&
                dirtyCount === 0 &&
                wtStats.activeCount === 0 &&
                host.status === "online",
              isMissingManaged:
                !wt.isMain &&
                wt.isManaged === true &&
                wtMissing &&
                wtStats.busySessions.length === 0 &&
                host.status === "online",
            });
          }
        } else if (isGitRepo && entry.cwd) {
          // Synthesize main checkout row so 0-linked or offline Git repos can still expand to inspect main checkout
          const mainStats = computeWorktreeSessionStats(
            snapshot.sessions,
            host.id,
            entry.cwd,
          );
          const syntheticMain: WorkspaceGitWorktreeEntry = {
            path: entry.cwd,
            branch: cachedMainGit?.branch || entry.branch || "",
            ...(cachedMainGit?.headSha ? { headSha: cachedMainGit.headSha } : {}),
            detached: cachedMainGit?.detached ?? false,
            isMain: true,
            isManaged: false,
            pathExists: entry.pathExists !== false,
            ...(typeof cachedMainGit?.dirtyCount === "number"
              ? { dirtyCount: cachedMainGit.dirtyCount }
              : {}),
          };
          wtRows.push({
            key: `${host.id}::${normalizeWorkspacePath(entry.cwd)}`,
            host,
            parentEntry: entry,
            repoRoot: entry.cwd,
            repoName: entry.project,
            entry: syntheticMain,
            displayBranch: formatWorktreeName(syntheticMain),
            provenance: "main",
            isMissing,
            dirtyCount: syntheticMain.dirtyCount,
            stats: mainStats,
            isIdleCleanManaged: false,
            isMissingManaged: false,
          });
        }

        wtRows.sort((a, b) => {
          const rankDiff =
            provenanceRank(a.provenance) - provenanceRank(b.provenance);
          if (rankDiff !== 0) return rankDiff;
          const branchDiff = a.displayBranch.localeCompare(b.displayBranch);
          if (branchDiff !== 0) return branchDiff;
          return a.entry.path.localeCompare(b.entry.path);
        });

        let managedCount = 0;
        let externalCount = 0;
        let linkedActiveSessionCount = 0;
        let hasLinkedWarning = false;
        const activeSessionIds = new Set<string>();
        const busySessionIds = new Set<string>();

        for (const s of stats.activeIdleSessions) activeSessionIds.add(s.id);
        for (const s of stats.busySessions) {
          activeSessionIds.add(s.id);
          busySessionIds.add(s.id);
        }

        for (const wt of wtRows) {
          for (const s of wt.stats.activeIdleSessions) {
            activeSessionIds.add(s.id);
          }
          for (const s of wt.stats.busySessions) {
            activeSessionIds.add(s.id);
            busySessionIds.add(s.id);
          }
          if (wt.provenance === "managed") managedCount += 1;
          if (wt.provenance === "external") externalCount += 1;
          if (wt.provenance !== "main") {
            linkedActiveSessionCount += wt.stats.activeCount;
            if (wt.isMissing || (wt.dirtyCount !== undefined && wt.dirtyCount > 0)) {
              hasLinkedWarning = true;
            }
          }
        }

        return {
          key: `${host.id}::${entry.id}`,
          host,
          entry,
          stats,
          isMissing,
          isOffline,
          isGitRepo,
          ...(worktreesResult ? { worktreesResult } : {}),
          worktreeRows: wtRows,
          managedCount,
          externalCount,
          linkedCount: managedCount + externalCount,
          linkedActiveSessionCount,
          totalActiveSessionCount: activeSessionIds.size,
          totalBusySessionCount: busySessionIds.size,
          hasLinkedWarning,
        };
      });

      return { host, cards };
    });
  }, [
    visibleHosts,
    snapshot.worktreesByRepo,
    snapshot.gitStatusByCwd,
    snapshot.sessions,
    snapshot.draftSession,
  ]);

  const allCards = useMemo(() => groups.flatMap((g) => g.cards), [groups]);

  const allNestedWorktrees = useMemo(() => {
    const seen = new Set<string>();
    const list: NestedWorktreeRow[] = [];
    for (const card of allCards) {
      for (const wt of card.worktreeRows) {
        if (seen.has(wt.key)) continue;
        seen.add(wt.key);
        list.push(wt);
      }
    }
    return list;
  }, [allCards]);

  const managedRoots = useMemo(() => {
    const seen = new Set<string>();
    const roots: string[] = [];
    for (const card of allCards) {
      if (card.host.status !== "online") continue;
      const root = card.worktreesResult?.managedRoot?.trim();
      if (!root) continue;
      const norm = normalizeWorkspacePath(root);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      roots.push(root);
    }
    return roots;
  }, [allCards]);

  const missingWorkspaceCandidates = useMemo(
    () =>
      allCards.filter(
        (c) =>
          c.host.status === "online" &&
          c.isMissing &&
          c.totalBusySessionCount === 0,
      ),
    [allCards],
  );

  const missingManagedWorktreeCandidates = useMemo(
    () => allNestedWorktrees.filter((wt) => wt.isMissingManaged),
    [allNestedWorktrees],
  );

  const missingTotalCount =
    missingWorkspaceCandidates.length + missingManagedWorktreeCandidates.length;

  const emptyCandidates = useMemo(
    () =>
      allCards.filter(
        (c) =>
          !c.isOffline &&
          c.stats.totalCount === 0 &&
          c.linkedActiveSessionCount === 0,
      ),
    [allCards],
  );

  // Strictly scoped to managed, clean, idle worktrees — NEVER touches Main or External
  const idleCleanWorktreeCandidates = useMemo(
    () => allNestedWorktrees.filter((wt) => wt.isIdleCleanManaged),
    [allNestedWorktrees],
  );

  useEffect(() => {
    if (bulkMode === "missing" && missingTotalCount === 0) {
      setBulkMode(null);
    } else if (bulkMode === "empty" && emptyCandidates.length === 0) {
      setBulkMode(null);
    } else if (
      bulkMode === "clean-worktrees" &&
      idleCleanWorktreeCandidates.length === 0
    ) {
      setBulkMode(null);
    }
  }, [
    bulkMode,
    missingTotalCount,
    emptyCandidates.length,
    idleCleanWorktreeCandidates.length,
  ]);

  const singleLocalHostMode =
    visibleHosts.length === 1 && visibleHosts[0]?.isLocal === true;

  const finishAddWorkspace = useCallback(
    async (host: HostNode, explicitPath?: string) => {
      setAddingWorkspace(true);
      try {
        let targetPath = explicitPath?.trim();
        if (!targetPath && host.isLocal) {
          const desktopWs = (
            typeof window !== "undefined"
              ? (window as unknown as PickDirectoryCapableWindow).metisDesktop
                  ?.workspaces
              : undefined
          );
          if (typeof desktopWs?.pickDirectory === "function") {
            const picked = await desktopWs.pickDirectory();
            const pickedPath =
              typeof picked === "string"
                ? picked.trim()
                : picked && typeof picked.path === "string"
                  ? picked.path.trim()
                  : "";
            if (!pickedPath) return;
            targetPath = pickedPath;
          }
        }

        const res = await bridge.createWorkspace(host.id, targetPath);
        if (!mountedRef.current) return;
        if (!res.ok) return;

        const label =
          res.project?.trim() || pathBaseName(res.cwd ?? targetPath) || "工作区";
        showFeedback({
          tone: "info",
          message:
            res.created === false
              ? `已关联主仓工作区「${label}」`
              : `已添加工作区「${label}」`,
        });

        await bridge.checkWorkspacePaths(host.id);
        const refreshCwd = res.cwd?.trim() || targetPath;
        if (refreshCwd) {
          await bridge.listWorkspaceWorktrees(host.id, refreshCwd, {
            includeStatus: true,
            refresh: true,
          });
        } else {
          await refreshHostWorktrees([host.id], { refresh: true });
        }
      } finally {
        if (mountedRef.current) setAddingWorkspace(false);
      }
    },
    [bridge, showFeedback, refreshHostWorktrees],
  );

  const handleClickAddWorkspace = () => {
    if (onlineHosts.length === 0 || addingWorkspace) return;
    if (onlineHosts.length === 1 && onlineHosts[0]?.isLocal) {
      void finishAddWorkspace(onlineHosts[0]);
      return;
    }
    setRemotePathInput("");
    setAddPopoverOpen((cur) => !cur);
  };

  const handleSubmitRemotePath = async () => {
    if (!selectedAddHost || selectedAddHost.isLocal) return;
    const trimmed = remotePathInput.trim();
    if (!trimmed) return;
    setAddPopoverOpen(false);
    setRemotePathInput("");
    await finishAddWorkspace(selectedAddHost, trimmed);
  };

  const toggleCardExpanded = (card: EnrichedWorkspaceCard, current: boolean) => {
    if (!card.isGitRepo) return;
    setExpandedOverrides((prev) => ({
      ...prev,
      [card.key]: !current,
    }));
  };

  const performRemoveCard = useCallback(
    async (
      card: EnrichedWorkspaceCard,
      archiveActiveSessions: boolean,
    ): Promise<void> => {
      setRemovingKey(card.key);
      try {
        const res = await bridge.deleteWorkspace(card.host.id, card.entry.id, {
          archiveActiveSessions,
        });
        if (!res.ok) {
          showFeedback({
            tone: "error",
            message: res.error || `从列表移除「${card.entry.project}」失败`,
          });
          return;
        }
        const archivedCount = res.archivedSessionIds?.length ?? 0;
        const archiveSuffix =
          archivedCount > 0 ? `（同时归档 ${archivedCount} 条会话）` : "";
        const canUndo = Boolean(card.entry.cwd && !card.isMissing);
        showFeedback({
          tone: "info",
          message: `已从列表移除「${card.entry.project}」${archiveSuffix} · 仅取消注册，硬盘文件未受影响`,
          ...(canUndo
            ? {
                undo: {
                  hostId: card.host.id,
                  cwd: card.entry.cwd,
                  project: card.entry.project,
                },
              }
            : {}),
        });
      } finally {
        if (mountedRef.current) {
          setRemovingKey((cur) => (cur === card.key ? null : cur));
        }
      }
    },
    [bridge, showFeedback],
  );

  const handleClickRemoveCard = (card: EnrichedWorkspaceCard) => {
    if (card.isOffline || card.totalBusySessionCount > 0 || removingKey) {
      return;
    }
    if (!card.isMissing && card.totalActiveSessionCount > 0) {
      setConfirmModal({
        kind: "confirm",
        hostId: card.host.id,
        hostName: card.host.name,
        workspaceId: card.entry.id,
        project: card.entry.project,
        cwd: card.entry.cwd,
        activeIdleCount: card.totalActiveSessionCount,
      });
      return;
    }
    void performRemoveCard(card, card.totalActiveSessionCount > 0);
  };

  const handleConfirmModalRemove = async (
    target: Extract<WorkspaceRemoveModalState, { kind: "confirm" }>,
  ) => {
    const res = await bridge.deleteWorkspace(
      target.hostId,
      target.workspaceId,
      {
        archiveActiveSessions: true,
      },
    );
    setConfirmModal(null);
    if (!res.ok) {
      showFeedback({
        tone: "error",
        message: res.error || `从列表移除「${target.project}」失败`,
      });
      return;
    }
    const archivedCount =
      res.archivedSessionIds?.length ?? target.activeIdleCount;
    showFeedback({
      tone: "info",
      message: `已从列表移除「${target.project}」并归档 ${archivedCount} 条会话 · 硬盘文件未受影响`,
    });
  };

  const handleUndoRemove = async () => {
    const undo = feedback?.undo;
    if (!undo) return;
    setFeedback(null);
    const res = await bridge.createWorkspace(undo.hostId, undo.cwd);
    if (res.ok) {
      showFeedback(
        {
          tone: "info",
          message: `已重新添加「${undo.project}」到工作区列表`,
        },
        3200,
      );
      void refreshHostWorktrees([undo.hostId], { refresh: true });
    } else {
      showFeedback({
        tone: "error",
        message: `恢复「${undo.project}」失败，可手动重新添加文件夹`,
      });
    }
  };

  const handleRunBulkMissingCleanup = async () => {
    if (bulkMode !== "missing" || missingTotalCount === 0 || bulkBusy) return;
    const wsTargets = [...missingWorkspaceCandidates];
    const wtTargets = [...missingManagedWorktreeCandidates];
    setBulkBusy(true);
    let removedWs = 0;
    let removedWt = 0;
    let archivedTotal = 0;
    let failedCount = 0;
    const touchedHostIds = new Set<string>();
    try {
      for (const item of wsTargets) {
        touchedHostIds.add(item.host.id);
        const res = await bridge.deleteWorkspace(item.host.id, item.entry.id, {
          archiveActiveSessions: item.totalActiveSessionCount > 0,
        });
        if (res.ok) {
          removedWs += 1;
          archivedTotal += res.archivedSessionIds?.length ?? 0;
        } else {
          failedCount += 1;
        }
      }
      for (const wt of wtTargets) {
        touchedHostIds.add(wt.host.id);
        const res = await bridge.removeWorkspaceWorktree(
          wt.host.id,
          wt.entry.path,
          {
            cwd: wt.repoRoot,
            force: true,
            deleteBranch: false,
            archiveSessions: wt.stats.activeIdleSessions.length > 0,
            allowExternal: false,
          },
        );
        if (res.ok) {
          removedWt += 1;
          archivedTotal += res.archivedSessionIds?.length ?? 0;
        } else {
          failedCount += 1;
        }
      }
      setBulkMode(null);
      if (touchedHostIds.size > 0) {
        await refreshHostWorktrees(Array.from(touchedHostIds), {
          refresh: true,
        });
      }
      const parts: string[] = [];
      if (removedWs > 0) parts.push(`${removedWs} 个失效工作区`);
      if (removedWt > 0) parts.push(`${removedWt} 个失效托管 Worktree`);
      const summary = parts.join("、") || "0 项";
      if (failedCount > 0) {
        showFeedback({
          tone: "error",
          message: `已清理 ${summary}，${failedCount} 项未能清理`,
        });
      } else {
        const archiveText =
          archivedTotal > 0 ? `，并归档 ${archivedTotal} 条空闲会话` : "";
        showFeedback({
          tone: "info",
          message: `已清理 ${summary}${archiveText}`,
        });
      }
    } finally {
      if (mountedRef.current) setBulkBusy(false);
    }
  };

  const handleRunBulkEmptyCleanup = async () => {
    if (bulkMode !== "empty" || emptyCandidates.length === 0 || bulkBusy) {
      return;
    }
    const targets = [...emptyCandidates];
    setBulkBusy(true);
    let removedCount = 0;
    let failedCount = 0;
    try {
      for (const item of targets) {
        const res = await bridge.deleteWorkspace(item.host.id, item.entry.id, {
          archiveActiveSessions: false,
        });
        if (res.ok) {
          removedCount += 1;
        } else {
          failedCount += 1;
        }
      }
      setBulkMode(null);
      if (failedCount > 0) {
        showFeedback({
          tone: "error",
          message: `已从列表移除 ${removedCount} 个工作区，${failedCount} 个未能移除`,
        });
      } else {
        showFeedback({
          tone: "info",
          message: `已从列表移除 ${removedCount} 个无会话工作区 · 硬盘文件未受影响`,
        });
      }
    } finally {
      if (mountedRef.current) setBulkBusy(false);
    }
  };

  const handleRunBulkWorktreeCleanup = async () => {
    if (
      bulkMode !== "clean-worktrees" ||
      idleCleanWorktreeCandidates.length === 0 ||
      bulkBusy
    ) {
      return;
    }
    const targets = [...idleCleanWorktreeCandidates];
    setBulkBusy(true);
    let removedCount = 0;
    let failedCount = 0;
    const touchedHostIds = new Set<string>();
    try {
      for (const item of targets) {
        if (!item.entry.isManaged || item.entry.isMain) continue;
        touchedHostIds.add(item.host.id);
        const res = await bridge.removeWorkspaceWorktree(
          item.host.id,
          item.entry.path,
          {
            cwd: item.repoRoot,
            force: false,
            deleteBranch: false,
            archiveSessions: false,
            allowExternal: false,
          },
        );
        if (res.ok) {
          removedCount += 1;
        } else {
          failedCount += 1;
        }
      }
      setBulkMode(null);
      if (touchedHostIds.size > 0) {
        await refreshHostWorktrees(Array.from(touchedHostIds), {
          refresh: true,
        });
      }
      if (failedCount > 0) {
        showFeedback({
          tone: "error",
          message: `已清理 ${removedCount} 个托管 Worktree，${failedCount} 个未能清理`,
        });
      } else {
        showFeedback({
          tone: "info",
          message: `已清理 ${removedCount} 个闲置干净托管 Worktree · 本地分支已保留`,
        });
      }
    } finally {
      if (mountedRef.current) setBulkBusy(false);
    }
  };

  const handleCopyWorktreePath = async (key: string, wtPath: string) => {
    const ok = await writeClipboardText(wtPath);
    if (!ok || !mountedRef.current) return;
    setCopiedWtKey(key);
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current);
    }
    copiedTimerRef.current = window.setTimeout(() => {
      setCopiedWtKey((cur) => (cur === key ? null : cur));
      copiedTimerRef.current = null;
    }, 1600);
  };

  const handleCreateSessionInWorktree = async (wt: NestedWorktreeRow) => {
    if (wt.host.status === "offline" || wt.isMissing) return;
    const draftGit: DraftGitConfig = wt.entry.isMain
      ? { mode: "local" }
      : {
          mode: "existing-worktree",
          worktreePath: wt.entry.path,
          ...(wt.entry.branch.trim()
            ? { worktreeBranch: wt.entry.branch.trim() }
            : {}),
          isManagedWorktree: wt.entry.isManaged,
        };
    await bridge.createSession(wt.host.id, wt.parentEntry.project, draftGit);
    onCloseSettings?.();
  };

  const worktreeModalStats = useMemo(() => {
    if (!worktreeRemoveTarget) return null;
    return computeWorktreeSessionStats(
      snapshot.sessions,
      worktreeRemoveTarget.hostId,
      worktreeRemoveTarget.worktreePath,
    );
  }, [worktreeRemoveTarget, snapshot.sessions]);

  const handleConfirmWorktreeRemove: WorktreeRemoveConfirmModalProps["onConfirm"] =
    async (opts) => {
      const target = worktreeRemoveTarget;
      if (!target) {
        return { ok: false, error: "未选择需要移除的 Worktree" };
      }
      setRemovingWtKey(target.key);
      try {
        const res = await bridge.removeWorkspaceWorktree(
          target.hostId,
          target.worktreePath,
          {
            cwd: target.repoRoot,
            force: opts.force,
            deleteBranch: opts.deleteBranch,
            archiveSessions: opts.archiveSessions,
            allowExternal: opts.allowExternal ?? !target.isManaged,
          },
        );
        if (!res.ok) {
          return {
            ok: false,
            ...(res.error ? { error: res.error } : {}),
            ...(res.code ? { code: res.code } : {}),
            ...(res.dirtyCount !== undefined
              ? { dirtyCount: res.dirtyCount }
              : {}),
          };
        }

        void bridge.listWorkspaceWorktrees(target.hostId, target.repoRoot, {
          includeStatus: true,
          refresh: true,
        });

        const archivedCount = res.archivedSessionIds?.length ?? 0;
        const archiveSuffix =
          archivedCount > 0 ? `，并归档 ${archivedCount} 条会话` : "";
        const verb = target.isManaged ? "已清理托管 Worktree" : "已移除外部 Worktree";
        if (res.branchDeleteError) {
          showFeedback(
            {
              tone: "warn",
              message: `${verb}「${target.displayBranch}」${archiveSuffix}，但本地分支未能删除：${res.branchDeleteError}`,
            },
            8000,
          );
        } else {
          const branchSuffix = res.branchDeleted ? "并删除本地分支" : "";
          showFeedback({
            tone: "info",
            message: `${verb}「${target.displayBranch}」${branchSuffix}${archiveSuffix}`,
          });
        }

        return { ok: true };
      } finally {
        if (mountedRef.current) {
          setRemovingWtKey((cur) => (cur === target.key ? null : cur));
        }
      }
    };

  const renderCard = (card: EnrichedWorkspaceCard) => {
    const defaultExpanded =
      card.linkedCount > 0 || card.isMissing || card.hasLinkedWarning;
    const isExpanded =
      card.isGitRepo && (expandedOverrides[card.key] ?? defaultExpanded);
    const hasBusy = card.totalBusySessionCount > 0;
    const removeDisabledReason = card.isOffline
      ? "节点离线，重连后可移除"
      : hasBusy
        ? "有运行中会话"
        : undefined;
    const isRemoving = removingKey === card.key;
    const canCreateWorktree =
      card.isGitRepo &&
      !card.isOffline &&
      !card.isMissing &&
      Boolean(bridge.createWorkspaceWorktree);

    const summaryParts: string[] = [];
    if (!card.isGitRepo) {
      summaryParts.push("纯目录");
    } else if (card.linkedCount === 0) {
      summaryParts.push("仅主仓");
    } else {
      if (card.managedCount > 0) summaryParts.push(`${card.managedCount} 托管`);
      if (card.externalCount > 0) summaryParts.push(`${card.externalCount} 外部`);
    }
    if (card.totalActiveSessionCount > 0) {
      summaryParts.push(
        card.totalBusySessionCount > 0
          ? `${card.totalActiveSessionCount} 活跃（${card.totalBusySessionCount} 运行中）`
          : `${card.totalActiveSessionCount} 活跃`,
      );
    }

    return (
      <div
        key={card.key}
        className={`ws-repo-card ${isExpanded ? "expanded" : ""}`}
        data-testid={`workspace-row-${card.entry.id}`}
      >
        <div className="ws-repo-head">
          <div className="ws-repo-head-left">
            {card.isGitRepo ? (
              <button
                type="button"
                className="ws-repo-disclosure"
                aria-expanded={isExpanded}
                aria-label={`${isExpanded ? "收起" : "展开"} ${card.entry.project} 的 Worktree 列表`}
                onClick={() => toggleCardExpanded(card, isExpanded)}
              >
                {isExpanded ? (
                  <ChevronDown size={14} aria-hidden="true" />
                ) : (
                  <ChevronRight size={14} aria-hidden="true" />
                )}
              </button>
            ) : (
              <span className="ws-repo-disclosure-spacer" aria-hidden="true" />
            )}

            <div className="ws-repo-identity">
              <div className="ws-repo-title-line">
                {card.isGitRepo ? (
                  <GitBranch
                    size={13}
                    className="ws-entry-icon"
                    aria-hidden="true"
                  />
                ) : (
                  <Folder
                    size={13}
                    className="ws-entry-icon"
                    aria-hidden="true"
                  />
                )}
                {card.isGitRepo ? (
                  <button
                    type="button"
                    className="ws-repo-name-btn"
                    title={card.entry.project}
                    onClick={() => toggleCardExpanded(card, isExpanded)}
                  >
                    {card.entry.project}
                  </button>
                ) : (
                  <span className="ws-repo-name" title={card.entry.project}>
                    {card.entry.project}
                  </span>
                )}
                {!card.host.isLocal && (
                  <span className="ws-remote-host-pill" title={card.host.name}>
                    {card.host.name}
                  </span>
                )}
                {card.isMissing && (
                  <span className="ws-badge ws-badge-missing">路径不存在</span>
                )}
                {card.isOffline && (
                  <span className="ws-badge ws-badge-offline">节点离线</span>
                )}
                {card.stats.hasDraft && (
                  <span className="ws-badge ws-badge-draft">当前草稿</span>
                )}
              </div>

              <div className="ws-repo-meta-line">
                {card.entry.cwd && (
                  <span className="ws-repo-path mono" title={card.entry.cwd}>
                    {card.entry.cwd}
                  </span>
                )}
                {summaryParts.length > 0 && (
                  <span
                    className={`ws-repo-summary tnum ${card.totalBusySessionCount > 0 ? "has-busy" : ""}`}
                  >
                    {summaryParts.join(" · ")}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="ws-repo-head-actions">
            {canCreateWorktree && (
              <button
                type="button"
                className="st-ghost-btn ws-repo-new-wt-btn"
                disabled={bulkBusy}
                onClick={() =>
                  setWorktreeCreateTarget({
                    cardKey: card.key,
                    hostId: card.host.id,
                    hostName: card.host.name,
                    isLocalHost: card.host.isLocal,
                    repoName: card.entry.project,
                    repoCwd: card.worktreesResult?.repoRoot || card.entry.cwd,
                  })
                }
                data-testid={`workspace-new-worktree-${card.entry.id}`}
              >
                <Plus size={12} aria-hidden="true" />
                <span>新建 Worktree</span>
              </button>
            )}
            {card.host.isLocal && (
              <button
                type="button"
                className="icon-btn icon-btn-sm ws-repo-icon-action"
                disabled={card.isMissing}
                title={card.isMissing ? "路径不存在，无法打开" : "打开目录"}
                aria-label={`打开目录 ${card.entry.project}`}
                onClick={() => void openLocalDirectory(card.entry.cwd)}
              >
                <FolderOpen size={13} aria-hidden="true" />
              </button>
            )}
            <span title={removeDisabledReason}>
              <button
                type="button"
                className="st-ghost-btn ws-remove-btn"
                disabled={
                  Boolean(removeDisabledReason) || isRemoving || bulkBusy
                }
                aria-label={`从列表移除工作区 ${card.entry.project}`}
                onClick={() => handleClickRemoveCard(card)}
              >
                <FolderMinus size={13} aria-hidden="true" />
                <span>{isRemoving ? "移除中…" : "移除"}</span>
              </button>
            </span>
          </div>
        </div>

        {isExpanded && (
          <div
            className="ws-repo-body"
            data-testid={`workspace-worktrees-${card.entry.id}`}
          >
            {card.worktreeRows.map((wt) => {
              const wtBusy = wt.stats.busySessions.length > 0;
              const wtOffline = wt.host.status === "offline";
              const wtRemoveDisabledReason = wtOffline
                ? "节点离线，重连后可操作"
                : wtBusy
                  ? "有运行中会话，请先停止"
                  : undefined;
              const isWtRemoving = removingWtKey === wt.key;
              const isCopied = copiedWtKey === wt.key;
              const isMain = wt.provenance === "main";
              const isExternal = wt.provenance === "external";

              return (
                <div
                  key={wt.key}
                  className="ws-wt-nested-row"
                  data-testid={
                    isMain
                      ? "worktree-main-row"
                      : isExternal
                        ? "external-worktree-row"
                        : "managed-worktree-row"
                  }
                >
                  <div className="ws-wt-nested-main">
                    <div className="ws-wt-nested-head">
                      {isMain ? (
                        <Folder
                          size={12}
                          className="ws-wt-row-icon"
                          aria-hidden="true"
                        />
                      ) : (
                        <GitFork
                          size={12}
                          className={`ws-wt-row-icon ${isExternal ? "is-external" : ""}`}
                          aria-hidden="true"
                        />
                      )}
                      <span
                        className="ws-wt-nested-branch mono"
                        title={
                          wt.entry.headSha
                            ? `${wt.displayBranch} (${wt.entry.headSha.slice(0, 7)})`
                            : wt.displayBranch
                        }
                      >
                        {wt.displayBranch}
                      </span>

                      <span
                        className={`ws-provenance-pill is-${wt.provenance}`}
                        title={
                          isExternal
                            ? `外部 Worktree：${wt.entry.path}`
                            : isMain
                              ? `主仓检出：${wt.entry.path}`
                              : `Metis 托管：${wt.entry.path}`
                        }
                      >
                        {isMain ? "主仓" : isExternal ? "外部" : "托管"}
                      </span>

                      {wt.isMissing ? (
                        <span className="ws-badge ws-badge-missing">
                          目录缺失
                        </span>
                      ) : wt.dirtyCount !== undefined && wt.dirtyCount > 0 ? (
                        <span className="ws-badge ws-badge-dirty tnum">
                          未提交 {wt.dirtyCount}
                        </span>
                      ) : wt.dirtyCount === 0 ? (
                        <span className="ws-badge ws-badge-clean">干净</span>
                      ) : null}

                      {wtBusy ? (
                        <span className="ws-wt-session-pill is-busy tnum">
                          <span
                            className="status-dot dot-working"
                            aria-hidden="true"
                          />
                          <span>
                            {wt.stats.busySessions.length} 运行中
                            {wt.stats.activeIdleSessions.length > 0
                              ? ` · ${wt.stats.activeIdleSessions.length} 活跃`
                              : ""}
                          </span>
                        </span>
                      ) : wt.stats.activeCount > 0 ? (
                        <span className="ws-wt-session-pill tnum">
                          {wt.stats.activeCount} 个活跃会话
                        </span>
                      ) : null}
                    </div>

                    <div className="ws-wt-nested-path mono" title={wt.entry.path}>
                      {wt.entry.path}
                    </div>
                  </div>

                  <div className="ws-wt-nested-actions">
                    <button
                      type="button"
                      className="st-ghost-btn ws-wt-session-btn"
                      disabled={wtOffline || wt.isMissing}
                      title={
                        wtOffline
                          ? "节点离线"
                          : wt.isMissing
                            ? "目录缺失，无法新建会话"
                            : `在 ${wt.displayBranch} 中新建会话`
                      }
                      aria-label={`在 ${wt.displayBranch} 中新建会话`}
                      onClick={() => void handleCreateSessionInWorktree(wt)}
                    >
                      <MessageSquarePlus size={12} aria-hidden="true" />
                      <span>新建会话</span>
                    </button>

                    <button
                      type="button"
                      className="icon-btn ws-wt-quick-btn"
                      title={isCopied ? "已复制路径" : "复制路径"}
                      aria-label={isCopied ? "已复制路径" : "复制路径"}
                      onClick={() =>
                        void handleCopyWorktreePath(wt.key, wt.entry.path)
                      }
                    >
                      {isCopied ? (
                        <Check size={12} aria-hidden="true" />
                      ) : (
                        <Copy size={12} aria-hidden="true" />
                      )}
                    </button>

                    {wt.host.isLocal && (
                      <button
                        type="button"
                        className="icon-btn ws-wt-quick-btn"
                        disabled={wt.isMissing}
                        title={
                          wt.isMissing ? "目录缺失，无法打开" : "打开目录"
                        }
                        aria-label={`打开目录 ${wt.displayBranch}`}
                        onClick={() => void openLocalDirectory(wt.entry.path)}
                      >
                        <FolderOpen size={12} aria-hidden="true" />
                      </button>
                    )}

                    {!isMain && (
                      <span title={wtRemoveDisabledReason}>
                        <button
                          type="button"
                          className={`st-ghost-btn ws-wt-delete-btn ${isExternal ? "is-external" : ""}`}
                          disabled={
                            Boolean(wtRemoveDisabledReason) ||
                            isWtRemoving ||
                            bulkBusy
                          }
                          aria-label={
                            isExternal
                              ? `移除外部 Worktree ${wt.displayBranch}`
                              : `清理托管 Worktree ${wt.displayBranch}`
                          }
                          onClick={() =>
                            setWorktreeRemoveTarget({
                              key: wt.key,
                              hostId: wt.host.id,
                              hostName: wt.host.name,
                              worktreePath: wt.entry.path,
                              repoRoot: wt.repoRoot,
                              ...(wt.entry.detached || !wt.entry.branch.trim()
                                ? {}
                                : { branch: wt.entry.branch.trim() }),
                              displayBranch: wt.displayBranch,
                              isManaged: wt.entry.isManaged,
                              ...(wt.dirtyCount !== undefined
                                ? { dirtyCount: wt.dirtyCount }
                                : {}),
                            })
                          }
                        >
                          <Trash2 size={12} aria-hidden="true" />
                          <span>
                            {isWtRemoving
                              ? isExternal
                                ? "移除中…"
                                : "清理中…"
                              : isExternal
                                ? "移除"
                                : "清理"}
                          </span>
                        </button>
                      </span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="ws-governance-root" data-testid="workspace-governance">
      <div className="ws-gov-bar">
        <div className="ws-gov-titles">
          <div className="ws-gov-heading">
            <span className="ws-gov-title">工作区与 Worktree</span>
            {worktreesLoading && !checking && (
              <span className="ws-gov-scanning">扫描中…</span>
            )}
          </div>
          {managedRoots.length > 0 ? (
            <div className="ws-gov-caption">
              <span>托管根目录:</span>
              <code
                className="ws-wt-root-path mono"
                title={managedRoots.join(" · ")}
              >
                {managedRoots.join(" · ")}
              </code>
            </div>
          ) : (
            <div className="ws-gov-caption">
              移除工作区仅取消注册，不删除磁盘代码；Worktree 隔离目录随仓库统一展示。
            </div>
          )}
        </div>

        <div className="ws-gov-actions">
          <div className="pop-anchor" ref={addPopoverRef}>
            <button
              type="button"
              className="btn-primary st-btn-sm"
              disabled={onlineHosts.length === 0 || addingWorkspace}
              aria-expanded={addPopoverOpen}
              onClick={handleClickAddWorkspace}
              data-testid="workspace-add-btn"
            >
              {addingWorkspace ? (
                <Loader2 size={12} className="spin-icon" aria-hidden="true" />
              ) : (
                <Plus size={13} aria-hidden="true" />
              )}
              <span>添加工作区</span>
            </button>

            {addPopoverOpen && selectedAddHost && (
              <div
                className="popover-menu drop-down align-right ws-add-popover"
                role="dialog"
                aria-label="添加工作区"
                data-testid="workspace-add-popover"
              >
                {onlineHosts.length > 1 && (
                  <div className="ws-add-field">
                    <span className="ws-add-label">目标节点</span>
                    <div className="ws-add-host-list">
                      {onlineHosts.map((host) => {
                        const active = host.id === selectedAddHost.id;
                        return (
                          <button
                            key={host.id}
                            type="button"
                            className={`ws-add-host-chip ${active ? "active" : ""}`}
                            onClick={() => setAddHostId(host.id)}
                          >
                            <span
                              className="status-dot dot-online"
                              aria-hidden="true"
                            />
                            <span>{host.name}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {selectedAddHost.isLocal ? (
                  <button
                    type="button"
                    className="btn-secondary st-btn-sm ws-add-local-pick"
                    onClick={() => {
                      setAddPopoverOpen(false);
                      void finishAddWorkspace(selectedAddHost);
                    }}
                  >
                    <FolderPlus size={13} aria-hidden="true" />
                    <span>选择本地文件夹…</span>
                  </button>
                ) : (
                  <div className="ws-add-remote-form">
                    <span className="ws-add-label">
                      远程路径 · {selectedAddHost.name}
                    </span>
                    <div className="ws-add-remote-row">
                      <input
                        type="text"
                        className="st-input st-input-grow mono"
                        value={remotePathInput}
                        onChange={(e) => setRemotePathInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) {
                            return;
                          }
                          if (e.key === "Enter" && remotePathInput.trim()) {
                            e.preventDefault();
                            void handleSubmitRemotePath();
                          }
                        }}
                        placeholder="/srv/projects/my-app"
                        aria-label="远程工作区路径"
                        autoFocus
                      />
                      <button
                        type="button"
                        className="btn-primary st-btn-sm"
                        disabled={!remotePathInput.trim() || addingWorkspace}
                        onClick={() => void handleSubmitRemotePath()}
                      >
                        添加
                      </button>
                    </div>
                    {bridge.browseRemoteDirectory && (
                      <button
                        type="button"
                        className="st-ghost-btn ws-add-browse-btn"
                        onClick={() => {
                          setAddPopoverOpen(false);
                          setRemoteDirHost(selectedAddHost);
                        }}
                      >
                        <FolderOpen size={12} aria-hidden="true" />
                        <span>浏览远程目录…</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          <button
            type="button"
            className="st-ghost-btn ws-recheck-btn"
            disabled={checking || onlineHostIds.length === 0}
            onClick={() => void runPathCheck(onlineHostIds, true)}
            title={
              onlineHostIds.length === 0
                ? "当前无在线节点可检测"
                : "重新检测在线节点的工作区路径与 Worktree 状态"
            }
            data-testid="workspace-recheck-btn"
          >
            <RefreshCw
              size={12}
              className={checking ? "spin-icon" : undefined}
              aria-hidden="true"
            />
            <span>{checking ? "检测中…" : "检测路径"}</span>
          </button>
        </div>
      </div>

      {(missingTotalCount > 0 ||
        emptyCandidates.length > 0 ||
        idleCleanWorktreeCandidates.length > 0) && (
        <div className="ws-bulk-toolbar" data-testid="workspace-bulk-toolbar">
          {missingTotalCount > 0 && (
            <button
              type="button"
              className={`btn-secondary st-btn-sm ws-bulk-trigger ${bulkMode === "missing" ? "active" : ""}`}
              disabled={bulkBusy}
              onClick={() =>
                setBulkMode((cur) => (cur === "missing" ? null : "missing"))
              }
            >
              <span>清理失效路径 ({missingTotalCount})</span>
            </button>
          )}
          {emptyCandidates.length > 0 && (
            <button
              type="button"
              className={`btn-secondary st-btn-sm ws-bulk-trigger ${bulkMode === "empty" ? "active" : ""}`}
              disabled={bulkBusy}
              onClick={() =>
                setBulkMode((cur) => (cur === "empty" ? null : "empty"))
              }
            >
              <span>清理无会话工作区 ({emptyCandidates.length})</span>
            </button>
          )}
          {idleCleanWorktreeCandidates.length > 0 && (
            <button
              type="button"
              className={`btn-secondary st-btn-sm ws-bulk-trigger ${bulkMode === "clean-worktrees" ? "active" : ""}`}
              disabled={bulkBusy}
              onClick={() =>
                setBulkMode((cur) =>
                  cur === "clean-worktrees" ? null : "clean-worktrees",
                )
              }
            >
              <GitFork size={12} aria-hidden="true" />
              <span>
                清理闲置干净 Worktree ({idleCleanWorktreeCandidates.length})
              </span>
            </button>
          )}
        </div>
      )}

      {bulkMode === "missing" && missingTotalCount > 0 && (
        <div
          className="ws-bulk-preview"
          role="region"
          aria-label="批量清理失效路径确认清单"
          data-testid="workspace-bulk-preview"
        >
          <div className="ws-bulk-preview-head">
            <div className="ws-bulk-preview-title">
              确认清理以下 {missingTotalCount} 项失效路径？
            </div>
            <div className="ws-bulk-preview-sub">
              失效工作区仅取消注册；失效托管 Worktree 将清理 Git 记录（不会触及主仓或外部 Worktree）。
            </div>
          </div>
          <div className="ws-bulk-preview-list">
            {missingWorkspaceCandidates.map((item) => (
              <div key={`ws-${item.key}`} className="ws-bulk-preview-item">
                <span className="ws-bulk-preview-name ws-bulk-preview-wt-head">
                  <Folder size={12} aria-hidden="true" />
                  <span>
                    {visibleHosts.length > 1
                      ? `${item.host.name} / ${item.entry.project}`
                      : item.entry.project}
                  </span>
                  <span className="ws-wt-repo-badge">失效工作区</span>
                </span>
                <span
                  className="ws-bulk-preview-path mono"
                  title={item.entry.cwd}
                >
                  {item.entry.cwd}
                </span>
                {item.totalActiveSessionCount > 0 && (
                  <span className="ws-bulk-preview-note">
                    含 {item.totalActiveSessionCount} 条空闲会话将一并归档
                  </span>
                )}
              </div>
            ))}
            {missingManagedWorktreeCandidates.map((wt) => (
              <div key={`wt-${wt.key}`} className="ws-bulk-preview-item">
                <span className="ws-bulk-preview-name ws-bulk-preview-wt-head">
                  <GitFork size={12} aria-hidden="true" />
                  <span className="mono">{wt.displayBranch}</span>
                  <span className="ws-wt-repo-badge">
                    {visibleHosts.length > 1
                      ? `${wt.host.name} / ${wt.repoName}`
                      : wt.repoName}
                  </span>
                  <span className="ws-wt-repo-badge">失效托管 Worktree</span>
                </span>
                <span
                  className="ws-bulk-preview-path mono"
                  title={wt.entry.path}
                >
                  {wt.entry.path}
                </span>
                {wt.stats.activeIdleSessions.length > 0 && (
                  <span className="ws-bulk-preview-note">
                    含 {wt.stats.activeIdleSessions.length} 条空闲会话将一并归档
                  </span>
                )}
              </div>
            ))}
          </div>
          <div className="ws-bulk-preview-actions">
            <button
              type="button"
              className="st-ghost-btn"
              disabled={bulkBusy}
              onClick={() => setBulkMode(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn-primary st-btn-sm"
              disabled={bulkBusy}
              onClick={() => void handleRunBulkMissingCleanup()}
            >
              {bulkBusy ? "正在清理…" : `清理 ${missingTotalCount} 项`}
            </button>
          </div>
        </div>
      )}

      {bulkMode === "empty" && emptyCandidates.length > 0 && (
        <div
          className="ws-bulk-preview"
          role="region"
          aria-label="批量移除无会话工作区确认清单"
          data-testid="workspace-bulk-preview"
        >
          <div className="ws-bulk-preview-head">
            <div className="ws-bulk-preview-title">
              确认从列表移除以下 {emptyCandidates.length} 个无会话工作区？
            </div>
            <div className="ws-bulk-preview-sub">
              仅取消 Metis 注册记录，不会删除硬盘上的任何代码或文件。
            </div>
          </div>
          <div className="ws-bulk-preview-list">
            {emptyCandidates.map((item) => (
              <div key={item.key} className="ws-bulk-preview-item">
                <span className="ws-bulk-preview-name">
                  {visibleHosts.length > 1
                    ? `${item.host.name} / ${item.entry.project}`
                    : item.entry.project}
                </span>
                <span
                  className="ws-bulk-preview-path mono"
                  title={item.entry.cwd}
                >
                  {item.entry.cwd}
                </span>
                {item.stats.hasDraft && (
                  <span className="ws-bulk-preview-draft-tag">
                    含当前草稿（移除后自动切换）
                  </span>
                )}
              </div>
            ))}
          </div>
          <div className="ws-bulk-preview-actions">
            <button
              type="button"
              className="st-ghost-btn"
              disabled={bulkBusy}
              onClick={() => setBulkMode(null)}
            >
              取消
            </button>
            <button
              type="button"
              className="btn-primary st-btn-sm"
              disabled={bulkBusy}
              onClick={() => void handleRunBulkEmptyCleanup()}
            >
              {bulkBusy
                ? "正在移除…"
                : `从列表移除 ${emptyCandidates.length} 项`}
            </button>
          </div>
        </div>
      )}

      {bulkMode === "clean-worktrees" &&
        idleCleanWorktreeCandidates.length > 0 && (
          <div
            className="ws-bulk-preview"
            role="region"
            aria-label="批量清理闲置干净 Worktree 确认清单"
            data-testid="worktree-bulk-preview"
          >
            <div className="ws-bulk-preview-head">
              <div className="ws-bulk-preview-title">
                确认清理以下 {idleCleanWorktreeCandidates.length} 个闲置干净托管
                Worktree？
              </div>
              <div className="ws-bulk-preview-sub">
                仅清理干净且无活跃会话的 Metis 托管 Worktree，不会触及主仓、外部
                Worktree 或删除本地分支。
              </div>
            </div>
            <div className="ws-bulk-preview-list">
              {idleCleanWorktreeCandidates.map((item) => (
                <div key={item.key} className="ws-bulk-preview-item">
                  <span className="ws-bulk-preview-name ws-bulk-preview-wt-head">
                    <GitFork size={12} aria-hidden="true" />
                    <span className="mono">{item.displayBranch}</span>
                    <span className="ws-wt-repo-badge">
                      {visibleHosts.length > 1
                        ? `${item.host.name} / ${item.repoName}`
                        : item.repoName}
                    </span>
                  </span>
                  <span
                    className="ws-bulk-preview-path mono"
                    title={item.entry.path}
                  >
                    {item.entry.path}
                  </span>
                </div>
              ))}
            </div>
            <div className="ws-bulk-preview-actions">
              <button
                type="button"
                className="st-ghost-btn"
                disabled={bulkBusy}
                onClick={() => setBulkMode(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="btn-primary st-btn-sm"
                disabled={bulkBusy}
                onClick={() => void handleRunBulkWorktreeCleanup()}
              >
                {bulkBusy
                  ? "正在清理…"
                  : `清理 ${idleCleanWorktreeCandidates.length} 个 Worktree`}
              </button>
            </div>
          </div>
        )}

      {feedback && (
        <div
          className={`ws-inline-feedback ${
            feedback.tone === "error"
              ? "error"
              : feedback.tone === "warn"
                ? "warn"
                : ""
          }`}
          role="status"
          aria-live="polite"
        >
          <span className="ws-inline-feedback-main">
            {feedback.tone === "error" || feedback.tone === "warn" ? (
              <AlertCircle size={13} aria-hidden="true" />
            ) : (
              <Check size={13} aria-hidden="true" />
            )}
            <span>{feedback.message}</span>
          </span>
          <span className="ws-inline-feedback-actions">
            {feedback.undo && (
              <button
                type="button"
                className="ws-inline-undo-btn"
                onClick={() => void handleUndoRemove()}
              >
                <RotateCcw size={12} />
                <span>撤销</span>
              </button>
            )}
            <button
              type="button"
              className="icon-btn icon-btn-sm"
              onClick={() => setFeedback(null)}
              aria-label="关闭提示"
            >
              <X size={12} />
            </button>
          </span>
        </div>
      )}

      {groups.length === 0 ? (
        <div className="st-muted">暂无可用节点。</div>
      ) : singleLocalHostMode ? (
        <div className="ws-repo-cards">
          {(groups[0]?.cards ?? []).length === 0 ? (
            <div className="ws-empty-state">
              <span className="st-muted">
                暂无已注册工作区，点击右上角「添加工作区」选择项目文件夹。
              </span>
            </div>
          ) : (
            groups[0]!.cards.map(renderCard)
          )}
        </div>
      ) : (
        groups.map(({ host, cards }) => (
          <section key={host.id} className="st-section ws-host-group">
            <div className="st-section-head">
              <div className="ws-host-title-group">
                <span
                  className={`status-dot ${
                    host.status === "online"
                      ? "dot-online"
                      : host.status === "degraded"
                        ? "dot-degraded"
                        : "dot-offline"
                  }`}
                />
                <span className="st-section-title">{host.name}</span>
                <span className={`st-pill ${host.status}`}>
                  {host.status === "online"
                    ? "在线"
                    : host.status === "degraded"
                      ? "连接异常"
                      : "离线"}
                </span>
              </div>
              <span className="st-muted tnum">{cards.length} 个工作区</span>
            </div>

            {cards.length === 0 ? (
              <div className="ws-empty-state">
                <span className="st-muted">暂无已注册工作区</span>
              </div>
            ) : (
              <div className="ws-repo-cards">{cards.map(renderCard)}</div>
            )}
          </section>
        ))
      )}

      {confirmModal && (
        <WorkspaceRemoveConfirmModal
          modal={confirmModal}
          onCancel={() => setConfirmModal(null)}
          onConfirm={handleConfirmModalRemove}
        />
      )}

      {remoteDirHost && (
        <RemoteDirModal
          nodeId={remoteDirHost.id}
          hostName={remoteDirHost.name}
          onSelectPath={(path) => finishAddWorkspace(remoteDirHost, path)}
          onClose={() => setRemoteDirHost(null)}
        />
      )}

      {worktreeCreateTarget && (
        <WorktreeCreateModal
          open={true}
          hostId={worktreeCreateTarget.hostId}
          hostName={worktreeCreateTarget.hostName}
          isLocalHost={worktreeCreateTarget.isLocalHost}
          repoName={worktreeCreateTarget.repoName}
          repoCwd={worktreeCreateTarget.repoCwd}
          gitStatus={lookupCachedGitStatus(
            snapshot.gitStatusByCwd,
            worktreeCreateTarget.hostId,
            worktreeCreateTarget.repoCwd,
          )}
          worktreesResult={lookupRepoWorktrees(
            snapshot.worktreesByRepo,
            worktreeCreateTarget.hostId,
            worktreeCreateTarget.repoCwd,
          )}
          bridge={bridge}
          defaultOpenSession={false}
          onClose={() => setWorktreeCreateTarget(null)}
          onCreated={(created) => {
            const target = worktreeCreateTarget;
            setExpandedOverrides((prev) => ({
              ...prev,
              [target.cardKey]: true,
            }));
            showFeedback({
              tone: "info",
              message: `已创建 Worktree「${created.branch || pathBaseName(created.worktreePath)}」`,
            });
            void bridge.listWorkspaceWorktrees(
              target.hostId,
              created.repoRoot || target.repoCwd,
              { includeStatus: true, refresh: true },
            );
            if (created.openSession) {
              void bridge
                .createSession(target.hostId, target.repoName, {
                  mode: "existing-worktree",
                  worktreePath: created.worktreePath,
                  ...(created.branch ? { worktreeBranch: created.branch } : {}),
                  isManagedWorktree: true,
                })
                .then(() => {
                  onCloseSettings?.();
                });
            }
          }}
        />
      )}

      {worktreeRemoveTarget && worktreeModalStats && (
        <WorktreeRemoveConfirmModal
          hostId={worktreeRemoveTarget.hostId}
          hostName={worktreeRemoveTarget.hostName}
          worktreePath={worktreeRemoveTarget.worktreePath}
          repoRoot={worktreeRemoveTarget.repoRoot}
          branch={worktreeRemoveTarget.branch}
          isManaged={worktreeRemoveTarget.isManaged}
          dirtyCount={worktreeRemoveTarget.dirtyCount}
          activeIdleSessionCount={worktreeModalStats.activeIdleSessions.length}
          activeBusySessionCount={worktreeModalStats.busySessions.length}
          onConfirm={handleConfirmWorktreeRemove}
          onClose={() => setWorktreeRemoveTarget(null)}
        />
      )}
    </div>
  );
}
