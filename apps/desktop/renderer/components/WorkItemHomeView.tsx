import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  FileDiff,
  FileText,
  FolderGit2,
  FolderMinus,
  GitBranch,
  GitFork,
  History,
  Link2,
  MessageSquarePlus,
  MessageSquareText,
  MoreHorizontal,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Sprout,
  Trash2,
  Unlink,
  X,
} from "lucide-react";
import type { WorkRunKind } from "@metis/protocol/work";
import { useMetisBridge } from "../bridge/context";
import { useRegisterOverlay } from "../keyboard/context";
import { createMarkdownImageResolver } from "../bridge/markdown-image-resolver";
import {
  isInternalMetisControlCwd,
  sameWorkspacePath,
  type OpenFileReferenceOptions,
  type ParsedFileReference,
} from "../bridge/path-utils";
import type {
  SessionItem,
  WorkActionRequest,
  WorkArtifactId,
  WorkBridgeNodeDto,
  WorkBridgeResponse,
  WorkConflictResolution,
  WorkDetailResponse,
  WorkEdgeDto,
  WorkEdgeKind,
  WorkExecutionLeaseDto,
  WorkGlassBoxCardDto,
  WorkId,
  WorkRecordDto,
  WorkSizingTier,
  WorkStatus,
  WorkspaceEntry,
} from "../bridge/types";
import { MetisSelect } from "./primitives/index";
import { WorkInteractiveDag } from "./WorkInteractiveDag";
import { WorkStatusMark } from "./WorkStatusMark";
import { WorktreeRemoveConfirmModal } from "./WorktreeRemoveConfirmModal";
import {
  WorkAcceptanceSection,
  WorkInlineDecisionStrip,
  WorkIntegrationStatusBanner,
  WorkSendBackModal,
  WorkSpecSection,
  WorkStageArtifactsSection,
  WorkStageBar,
  WorkSubitemsSection,
  getStageSectionOrder,
  requiresApproveFriction,
  resolvePrimaryTopLevelSession,
  resolveWorkStagePrimaryAction,
  type WorkApproveUiOptions,
  type WorkHandoffDispatchOptions,
  type WorkSendBackResult,
  type WorkSendBackSubmitPayload,
} from "./WorkSharedSections";
import {
  BRIDGE_EDITABLE_STATUSES,
  extractWorkWorkspaces,
  formatBridgeRelativeTime,
  formatWorkEventHuman,
} from "./bridge-view-utils";
import {
  WORK_ISOLATION_LABEL,
  WORK_STATUS_LABEL,
  buildDefaultInPlaceCommitMessage,
  formatWorkAccessibleLabel,
  formatWorkEdgeSourceLabel,
  formatWorkExecutorLabel,
  formatWorkRoleLabel,
  formatWorkRunStatusLabel,
  isReadOnlyRoleSpec,
  isReadOnlyWorkSession,
  isWorkTerminal,
  listSelectableWorkRoles,
  resolveDefaultIsolateChecked,
  resolveRecommendedRoleIdForWork,
  resolveWorkInPlaceAwaitingState,
  resolveWorkWorktreeContext,
  type WorkRoleCatalogItem,
} from "./work-view-utils";

export interface WorkItemHomeViewProps {
  readonly nodeId: string;
  readonly workId: WorkId;
  readonly bridgeData: WorkBridgeResponse | null;
  readonly allWorks: readonly WorkRecordDto[];
  readonly graphEdges?: readonly WorkEdgeDto[];
  readonly sessions: readonly SessionItem[];
  readonly hostWorkspaces: readonly WorkspaceEntry[];
  readonly rolesCatalog?: readonly WorkRoleCatalogItem[];
  readonly hasConcurrentInPlaceWritePeer?: boolean;
  readonly onBack: () => void;
  readonly onFocusProjectInGraph?: (projectKey: string) => void;
  readonly onSelectWork: (workId: WorkId) => void;
  readonly onSelectSession?: (sessionId: string, hostId?: string) => void;
  readonly onOpenSubagent?: (subagentId: string, hostId?: string) => void;
  readonly onCreateWorkSession?: (
    work: WorkRecordDto,
    cwd?: string | null,
    hostIdOverride?: string,
    explicitRoleId?: string | null,
  ) => Promise<void> | void;
  readonly onOpenWorkInspector?: (ctx: {
    readonly hostId: string;
    readonly cwd: string;
    readonly project?: string;
    readonly tab?: "diff" | "files";
  }) => void;
  readonly onOpenFile?: (
    target: ParsedFileReference,
    options?: OpenFileReferenceOptions,
  ) => void;
  readonly onRequestFriction?: (
    action: "approve" | "land_integration" | "compost" | "supersede" | "resolve_conflict",
    work: WorkRecordDto,
    card?: WorkGlassBoxCardDto,
    opts?: {
      readonly resolution?: WorkConflictResolution;
      readonly explicitChecklist?: readonly string[];
      readonly toStatus?: WorkStatus;
      readonly commitInPlace?: boolean;
      readonly commitPaths?: readonly string[];
      readonly commitMessage?: string;
    },
  ) => void;
  readonly onAskMetis?: (work: WorkRecordDto) => void;
  readonly onUpdated?: () => Promise<void> | void;
  readonly refreshSeq?: number;
  readonly externalFocusedArtifact?: {
    readonly artifactId: WorkArtifactId;
    readonly nonce: number;
  } | null;
}

const RUN_KIND_LABEL: Readonly<Record<WorkRunKind, string>> = {
  execute: "执行",
  audit: "独立复核",
  ask: "追问",
  router: "规划路由",
  hygiene: "巡检",
};

const LEASE_STATUS_LABEL: Readonly<Record<string, string>> = {
  active: "使用中",
  released: "已释放",
  orphaned: "待回收",
};

export function isBoundSessionCwdMismatched(
  session: SessionItem | undefined,
  linkedCwd: string | null,
  leases: readonly WorkExecutionLeaseDto[] | undefined,
  currentMountId?: string | null,
): boolean {
  const targetCwd = linkedCwd?.trim();
  const sessionCwd = session?.cwd?.trim();
  if (!targetCwd || !sessionCwd) return false;
  if (sameWorkspacePath(sessionCwd, targetCwd)) return false;
  if (
    session?.mainRepoRoot &&
    sameWorkspacePath(session.mainRepoRoot, targetCwd)
  ) {
    return false;
  }
  if (session?.repoRoot && sameWorkspacePath(session.repoRoot, targetCwd)) {
    return false;
  }
  if (
    leases?.some(
      (lease) =>
        lease.checkoutPath?.trim() &&
        (!currentMountId || lease.mountId === currentMountId) &&
        sameWorkspacePath(lease.checkoutPath, sessionCwd),
    )
  ) {
    return false;
  }
  return true;
}

export function WorkItemHomeView({
  nodeId,
  workId,
  bridgeData,
  allWorks,
  graphEdges,
  sessions,
  hostWorkspaces,
  rolesCatalog,
  hasConcurrentInPlaceWritePeer = false,
  onBack,
  onFocusProjectInGraph,
  onSelectWork,
  onSelectSession,
  onOpenSubagent,
  onCreateWorkSession,
  onOpenWorkInspector,
  onOpenFile,
  onRequestFriction,
  onAskMetis,
  onUpdated,
  refreshSeq = 0,
  externalFocusedArtifact = null,
}: WorkItemHomeViewProps) {
  const { bridge, snapshot } = useMetisBridge();
  const effectiveRolesCatalog = useMemo<readonly WorkRoleCatalogItem[]>(
    () => rolesCatalog ?? snapshot?.rolesByNode?.[nodeId] ?? [],
    [nodeId, rolesCatalog, snapshot?.rolesByNode],
  );
  const selectableRoles = useMemo(
    () => listSelectableWorkRoles(effectiveRolesCatalog),
    [effectiveRolesCatalog],
  );

  const [detail, setDetail] = useState<WorkDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [worktreeRemoveOpen, setWorktreeRemoveOpen] = useState(false);

  // Header overflow menu (replaces legacy status <select> + houses manual override / destructive ops)
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);

  // Unified 2-way send-back modal
  const [sendBackModal, setSendBackModal] = useState<{
    readonly open: boolean;
    readonly mode: "active" | "shaping";
    readonly criterion: string | null;
  }>({ open: false, mode: "active", criterion: null });

  // Jump-to-artifact focus from acceptance evidence links or metis:// virtual URIs
  const [focusedArt, setFocusedArt] = useState<{
    readonly id: WorkArtifactId;
    readonly nonce: number;
  } | null>(null);

  useEffect(() => {
    if (!externalFocusedArtifact) return;
    setFocusedArt((prev) => ({
      id: externalFocusedArtifact.artifactId,
      nonce: Math.max((prev?.nonce ?? 0) + 1, externalFocusedArtifact.nonce),
    }));
  }, [externalFocusedArtifact]);

  // Delayed mount inline picker
  const [mountPickerOpen, setMountPickerOpen] = useState(false);
  const [mountPathInput, setMountPathInput] = useState("");

  // Add child sub-item loading state
  const [addingChild, setAddingChild] = useState(false);

  // Bind existing session picker & subagents accordion
  const [bindPickerOpen, setBindPickerOpen] = useState(false);
  const [subagentsExpanded, setSubagentsExpanded] = useState(true);
  const [newSessionRoleMenuOpen, setNewSessionRoleMenuOpen] = useState(false);
  const newSessionRoleMenuRef = useRef<HTMLDivElement | null>(null);
  const [handoffCwdPicker, setHandoffCwdPicker] = useState<{
    readonly open: boolean;
    readonly mode?: "dispatch" | "approve";
    readonly pendingOpts?: WorkHandoffDispatchOptions;
    readonly pendingApproveOpts?: WorkApproveUiOptions;
  }>({ open: false });

  useRegisterOverlay(newSessionRoleMenuOpen);

  useEffect(() => {
    if (!newSessionRoleMenuOpen) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        newSessionRoleMenuRef.current &&
        target &&
        !newSessionRoleMenuRef.current.contains(target)
      ) {
        setNewSessionRoleMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setNewSessionRoleMenuOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [newSessionRoleMenuOpen]);

  // Low-frequency edge editor
  const [edgeFormOpen, setEdgeFormOpen] = useState(false);
  const [edgeTargetId, setEdgeTargetId] = useState<string>("");
  const [edgeKind, setEdgeKind] = useState<WorkEdgeKind>("blocks");
  const [edgeDirection, setEdgeDirection] = useState<"upstream" | "downstream">(
    "upstream",
  );
  const [edgeReason, setEdgeReason] = useState("");

  // Collapsible history toggle in right rail
  const [historyExpanded, setHistoryExpanded] = useState(false);

  // Explicit human opt-in for committing attributed paths on in_place review approval
  const [commitInPlace, setCommitInPlace] = useState(false);
  const [commitMessage, setCommitMessage] = useState("");
  const commitMsgWorkIdRef = useRef<string | null>(null);

  const mountedRef = useRef(true);
  const nodeIdRef = useRef(nodeId);
  nodeIdRef.current = nodeId;
  const workIdRef = useRef(workId);
  workIdRef.current = workId;
  const detailReqSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!moreMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (moreMenuRef.current && target && !moreMenuRef.current.contains(target)) {
        setMoreMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setMoreMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [moreMenuOpen]);

  const loadDetail = useCallback(
    async (opts?: { readonly silent?: boolean }) => {
      const targetNodeId = nodeIdRef.current;
      const targetWorkId = workIdRef.current;
      const seq = (detailReqSeqRef.current += 1);
      if (!targetNodeId || !targetWorkId || !bridge.getWorkDetail) {
        setLoading(false);
        return;
      }
      if (!opts?.silent) {
        setLoading(true);
        setError(null);
      }
      try {
        const res = await bridge.getWorkDetail(targetNodeId, targetWorkId);
        if (
          !mountedRef.current ||
          nodeIdRef.current !== targetNodeId ||
          workIdRef.current !== targetWorkId ||
          detailReqSeqRef.current !== seq
        ) {
          return;
        }
        if (!res.ok || !res.detail) {
          if (!opts?.silent) {
            setError(res.error ?? "加载事项详情失败");
            setDetail(null);
          }
        } else {
          setDetail(res.detail);
          setError(null);
        }
      } catch (err) {
        if (
          !opts?.silent &&
          mountedRef.current &&
          nodeIdRef.current === targetNodeId &&
          workIdRef.current === targetWorkId &&
          detailReqSeqRef.current === seq
        ) {
          setError(err instanceof Error ? err.message : "加载事项详情失败");
        }
      } finally {
        if (
          !opts?.silent &&
          mountedRef.current &&
          nodeIdRef.current === targetNodeId &&
          workIdRef.current === targetWorkId &&
          detailReqSeqRef.current === seq
        ) {
          setLoading(false);
        }
      }
    },
    [bridge],
  );

  useEffect(() => {
    setMountPickerOpen(false);
    setBindPickerOpen(false);
    setMoreMenuOpen(false);
    setSendBackModal({ open: false, mode: "active", criterion: null });
    setFocusedArt(null);
    setNotice(null);
    setCommitInPlace(false);
    setCommitMessage("");
    void loadDetail();
  }, [loadDetail, nodeId, workId]);

  const prevRefreshSeqRef = useRef(refreshSeq);
  useEffect(() => {
    if (refreshSeq > prevRefreshSeqRef.current) {
      prevRefreshSeqRef.current = refreshSeq;
      void loadDetail({ silent: true });
    } else {
      prevRefreshSeqRef.current = refreshSeq;
    }
  }, [loadDetail, refreshSeq]);

  const fallbackWork = useMemo(
    () => allWorks.find((w) => w.id === workId) ?? null,
    [allWorks, workId],
  );

  const bridgeNode = useMemo<WorkBridgeNodeDto | null>(() => {
    if (!bridgeData) return null;
    for (const cluster of bridgeData.connectedClusters) {
      const hit = cluster.nodes.find((n) => n.work.id === workId);
      if (hit) return hit;
    }
    return bridgeData.standaloneWorks.find((n) => n.work.id === workId) ?? null;
  }, [bridgeData, workId]);

  const work = detail?.work ?? bridgeNode?.work ?? fallbackWork;
  const card = detail?.card ?? null;

  useEffect(() => {
    if (!work) return;
    if (commitMsgWorkIdRef.current !== work.id) {
      commitMsgWorkIdRef.current = work.id;
      setCommitInPlace(false);
      setCommitMessage(buildDefaultInPlaceCommitMessage(work));
    }
  }, [work]);

  const worksById = useMemo(() => {
    const map = new Map<WorkId, WorkRecordDto>();
    for (const w of allWorks) map.set(w.id, w);
    if (work) map.set(work.id, work);
    return map;
  }, [allWorks, work]);

  const workspaces = useMemo(() => {
    const list: string[] = [];
    if (work) {
      for (const ws of extractWorkWorkspaces(work)) {
        if (!list.includes(ws)) list.push(ws);
      }
    }
    const detailAuthoritativelyUnbound =
      detail?.work.id === workId &&
      !detail.mount &&
      !detail.work.workspaceMountId &&
      !detail.work.projectKey?.trim();
    if (!detailAuthoritativelyUnbound) {
      for (const ws of bridgeNode?.workspaces ?? []) {
        if (ws.trim() && !list.includes(ws.trim())) list.push(ws.trim());
      }
    }
    return list;
  }, [
    bridgeNode?.workspaces,
    detail?.mount,
    detail?.work.id,
    detail?.work.projectKey,
    detail?.work.workspaceMountId,
    work,
    workId,
  ]);

  const effectiveWorkCwd = useMemo(() => {
    const direct = detail?.linkedCwd?.trim() || detail?.mount?.rootPath?.trim();
    if (direct && !isInternalMetisControlCwd(direct)) return direct;
    const activeMountId =
      detail?.work.id === workId
        ? (detail.mount?.id ?? detail.work.workspaceMountId ?? null)
        : (detail?.mount?.id ?? work?.workspaceMountId ?? null);
    if (activeMountId) {
      const leasePath = (detail?.leases ?? work?.activeLeases ?? []).find(
        (l) =>
          l.status === "active" &&
          l.mountId === activeMountId &&
          l.checkoutPath?.trim() &&
          !isInternalMetisControlCwd(l.checkoutPath),
      )?.checkoutPath?.trim();
      if (leasePath) return leasePath;
    }
    const candidates = [
      ...(work?.projectKey?.trim() ? [work.projectKey.trim()] : []),
      ...workspaces,
    ];
    for (const candidate of candidates) {
      if (
        candidate.startsWith("/") ||
        candidate.startsWith("~") ||
        /^[A-Za-z]:[\\/]/.test(candidate)
      ) {
        if (!isInternalMetisControlCwd(candidate)) return candidate;
        continue;
      }
      const matched = hostWorkspaces.find(
        (ws) =>
          ws.project.toLowerCase() === candidate.toLowerCase() ||
          sameWorkspacePath(ws.cwd, candidate),
      );
      if (matched?.cwd?.trim() && !isInternalMetisControlCwd(matched.cwd)) {
        return matched.cwd.trim();
      }
    }
    return undefined;
  }, [
    detail?.leases,
    detail?.linkedCwd,
    detail?.mount?.id,
    detail?.mount?.rootPath,
    detail?.work.id,
    detail?.work.workspaceMountId,
    hostWorkspaces,
    work?.activeLeases,
    work?.projectKey,
    work?.workspaceMountId,
    workId,
    workspaces,
  ]);

  const supportsDiff = useMemo(() => {
    if (detail?.workspaceCapabilities?.supportsDiff !== undefined) {
      return detail.workspaceCapabilities.supportsDiff;
    }
    if (detail?.mount) {
      const driver: string = detail.mount.driver;
      return driver === "git" || driver === "git_worktree";
    }
    if (effectiveWorkCwd) {
      const matchedWs = hostWorkspaces.find((ws) =>
        sameWorkspacePath(ws.cwd, effectiveWorkCwd),
      );
      if (matchedWs) return matchedWs.isGitRepo === true;
    }
    return false;
  }, [
    detail?.mount,
    detail?.workspaceCapabilities?.supportsDiff,
    effectiveWorkCwd,
    hostWorkspaces,
  ]);

  const supportsIsolatedCheckout = useMemo(() => {
    if (detail?.workspaceCapabilities?.supportsIsolatedCheckout !== undefined) {
      return detail.workspaceCapabilities.supportsIsolatedCheckout;
    }
    return supportsDiff;
  }, [detail?.workspaceCapabilities?.supportsIsolatedCheckout, supportsDiff]);

  const handleOpenWorkFile = useMemo(() => {
    if (!onOpenFile) return undefined;
    return (target: ParsedFileReference) => {
      onOpenFile(
        target,
        effectiveWorkCwd ? { baseCwd: effectiveWorkCwd } : undefined,
      );
    };
  }, [onOpenFile, effectiveWorkCwd]);

  const workImageResolver = useMemo(
    () =>
      createMarkdownImageResolver({
        bridge,
        nodeId,
        workspaceCwd: effectiveWorkCwd,
      }),
    [bridge, nodeId, effectiveWorkCwd],
  );

  // Merge bound sessions from bridge bindings + live snapshot sessions, strictly separating
  // current-host top-level sessions vs subagents while excluding archived/sidecar/cross-host IDs.
  const { topLevelBoundSessions, allSubagents, primaryTopLevelSession } = useMemo(() => {
    const hostSessions = sessions.filter((s) => s.hostId === nodeId);
    const allHostSessionById = new Map<string, SessionItem>();
    const activeHostSessionById = new Map<string, SessionItem>();
    const subagentsByParent = new Map<string, SessionItem[]>();

    for (const s of hostSessions) {
      allHostSessionById.set(s.id, s);
      if (s.archived) continue;
      activeHostSessionById.set(s.id, s);
      if (s.origin === "subagent" && s.parentSessionId) {
        const list = subagentsByParent.get(s.parentSessionId) ?? [];
        list.push(s);
        subagentsByParent.set(s.parentSessionId, list);
      }
    }

    const activeBridgeSubagentsById = new Map(
      (bridgeNode?.activeSubagents ?? []).map((sub) => [sub.sessionId, sub]),
    );

    const boundIds = new Set<string>();
    for (const s of bridgeNode?.boundSessions ?? []) {
      boundIds.add(s.sessionId);
    }
    if (bridgeData?.sessionBindings) {
      for (const [sid, wid] of Object.entries(bridgeData.sessionBindings)) {
        if (wid === workId) boundIds.add(sid);
      }
    }
    for (const s of hostSessions) {
      if (!s.archived && s.pendingWorkId === workId) {
        boundIds.add(s.id);
      }
    }

    const topIds = new Set<string>();
    const subMap = new Map<
      string,
      { readonly id: string; readonly label: string; readonly status: string }
    >();

    for (const sid of boundIds) {
      const known = allHostSessionById.get(sid);
      if (known) {
        if (known.archived || known.origin === "sidecar") continue;
        if (known.origin === "subagent") {
          subMap.set(known.id, {
            id: known.id,
            label: known.subagentLabel ?? known.subagentName ?? known.title,
            status: known.status,
          });
          const parentTop = resolvePrimaryTopLevelSession({
            activeSession: known,
            allSessions: hostSessions,
          });
          if (parentTop) topIds.add(parentTop.id);
          continue;
        }
        topIds.add(known.id);
        continue;
      }

      // Skip IDs belonging to a different host
      if (sessions.some((s) => s.id === sid && s.hostId !== nodeId)) {
        continue;
      }

      // Never promote a known bridge subagent into topLevelBoundSessions
      const bridgeSub = activeBridgeSubagentsById.get(sid);
      if (bridgeSub) {
        subMap.set(bridgeSub.sessionId, {
          id: bridgeSub.sessionId,
          label: bridgeSub.label,
          status: bridgeSub.state,
        });
        if (bridgeSub.parentSessionId) {
          const parentTop = resolvePrimaryTopLevelSession({
            activeSession: allHostSessionById.get(bridgeSub.parentSessionId),
            allSessions: hostSessions,
          });
          if (parentTop) topIds.add(parentTop.id);
        }
        continue;
      }

      topIds.add(sid);
    }

    const topList: Array<{
      readonly sessionId: string;
      readonly title: string;
      readonly status: string;
      readonly roleId?: string;
      readonly roleLabel: string;
      readonly isReadOnly: boolean;
      readonly model?: string;
      readonly updatedLabel?: string;
      readonly session?: SessionItem;
    }> = [];

    for (const sid of topIds) {
      const live = activeHostSessionById.get(sid);
      const summary = bridgeNode?.boundSessions.find((b) => b.sessionId === sid);
      for (const sub of subagentsByParent.get(sid) ?? []) {
        subMap.set(sub.id, {
          id: sub.id,
          label: sub.subagentLabel ?? sub.subagentName ?? sub.title,
          status: sub.status,
        });
      }
      for (const sub of bridgeNode?.activeSubagents ?? []) {
        if (sub.parentSessionId === sid && !subMap.has(sub.sessionId)) {
          subMap.set(sub.sessionId, {
            id: sub.sessionId,
            label: sub.label,
            status: sub.state,
          });
        }
      }
      const isReviewer = live?.roleId === "reviewer";
      const reviewerRoleLabel = isReviewer
        ? /方案|规格/.test(live?.title ?? summary?.title ?? "")
          ? "对抗审查 · 规格评审"
          : /交付|验收/.test(live?.title ?? summary?.title ?? "")
            ? "对抗审查 · 交付验收"
            : "对抗审查"
        : null;
      topList.push({
        sessionId: sid,
        title: live?.title ?? summary?.title ?? "主控对话",
        status: live?.status ?? summary?.state ?? "idle",
        roleId: live?.roleId,
        roleLabel:
          reviewerRoleLabel ||
          live?.roleName?.trim() ||
          formatWorkRoleLabel(live?.roleId, effectiveRolesCatalog) ||
          "顶层主会话",
        isReadOnly: isReadOnlyWorkSession(live, effectiveRolesCatalog),
        model: live?.model ?? summary?.model,
        updatedLabel: live?.updatedLabel,
        session: live,
      });
    }

    const boundLiveSessions = [...boundIds]
      .map((sid) => activeHostSessionById.get(sid))
      .filter((s): s is SessionItem => Boolean(s));
    const resolvedPrimary = resolvePrimaryTopLevelSession({
      boundSessions: boundLiveSessions,
      allSessions: hostSessions,
      preferredSessionId: work?.liveExecution?.sessionId ?? null,
    });

    // Ensure resolvedPrimary appears first if present
    if (resolvedPrimary) {
      topList.sort((a, b) =>
        a.sessionId === resolvedPrimary.id
          ? -1
          : b.sessionId === resolvedPrimary.id
            ? 1
            : 0,
      );
    }

    return {
      topLevelBoundSessions: topList,
      allSubagents: [...subMap.values()],
      primaryTopLevelSession:
        resolvedPrimary ??
        (topList[0]
          ? {
              id: topList[0].sessionId,
              title: topList[0].title,
              hostId: nodeId,
            }
          : null),
    };
  }, [
    bridgeData?.sessionBindings,
    bridgeNode,
    effectiveRolesCatalog,
    nodeId,
    sessions,
    work?.liveExecution?.sessionId,
    workId,
  ]);

  const unboundHostSessions = useMemo(() => {
    const boundSet = new Set(topLevelBoundSessions.map((s) => s.sessionId));
    return sessions.filter(
      (s) =>
        !s.archived &&
        !s.isDraft &&
        s.origin !== "subagent" &&
        s.origin !== "sidecar" &&
        s.roleId !== "reviewer" &&
        s.hostId === nodeId &&
        !boundSet.has(s.id),
    );
  }, [nodeId, sessions, topLevelBoundSessions]);

  const mergedEdges = useMemo(() => {
    const seen = new Set<string>();
    const out: WorkEdgeDto[] = [];
    for (const src of [detail?.edges ?? [], graphEdges ?? []]) {
      for (const e of src) {
        const key = `${e.fromId}->${e.toId}:${e.kind}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(e);
      }
    }
    return out;
  }, [detail?.edges, graphEdges]);

  const incomingBlockers = useMemo(
    () => mergedEdges.filter((e) => e.kind === "blocks" && e.toId === workId),
    [mergedEdges, workId],
  );

  const replacementWorkId = useMemo(() => {
    const edge = mergedEdges.find(
      (e) =>
        e.kind === "supersedes" && (e.toId === workId || e.fromId === workId),
    );
    if (!edge) return null;
    return edge.toId === workId ? edge.fromId : edge.toId;
  }, [mergedEdges, workId]);

  const neighborhoodWorks = useMemo(() => {
    const currentProjectKey = work?.projectKey?.trim() || workspaces[0] || null;
    const map = new Map<
      WorkId,
      {
        readonly id: WorkId;
        readonly title: string;
        readonly status: WorkStatus;
        readonly projectKey: string | null;
      }
    >();
    for (const [id, record] of worksById.entries()) {
      map.set(id, {
        id: record.id,
        title: record.title,
        status: record.status,
        projectKey:
          id === workId
            ? (work?.projectKey ?? record.projectKey ?? currentProjectKey)
            : record.projectKey,
      });
    }
    for (const e of mergedEdges) {
      for (const id of [e.fromId, e.toId]) {
        if (!map.has(id)) {
          map.set(id, {
            id,
            title: "关联事项",
            status: "ready",
            projectKey: work?.projectKey ?? null,
          });
        }
      }
    }
    return [...map.values()];
  }, [mergedEdges, work?.projectKey, workId, worksById, workspaces]);

  const hasNeighborhoodEdges = useMemo(
    () => mergedEdges.some((e) => e.fromId === workId || e.toId === workId),
    [mergedEdges, workId],
  );

  const relations = useMemo(() => {
    const upstream: Array<{
      readonly id: WorkId;
      readonly title: string;
      readonly hasTitle: boolean;
      readonly status?: WorkStatus;
      readonly reason: string;
      readonly source?: string;
    }> = [];
    const downstream: Array<{
      readonly id: WorkId;
      readonly title: string;
      readonly hasTitle: boolean;
      readonly status?: WorkStatus;
      readonly reason: string;
      readonly source?: string;
    }> = [];
    const conflicts: Array<{
      readonly id: WorkId;
      readonly title: string;
      readonly hasTitle: boolean;
      readonly kind: "contradicts" | "supersedes";
      readonly fromId: WorkId;
      readonly toId: WorkId;
      readonly reason: string;
      readonly source?: string;
    }> = [];

    const seenUp = new Set<WorkId>();
    const seenDown = new Set<WorkId>();
    const seenConf = new Set<string>();

    for (const e of mergedEdges) {
      if (e.kind === "blocks" && e.toId === workId && !seenUp.has(e.fromId)) {
        seenUp.add(e.fromId);
        const peer = worksById.get(e.fromId);
        upstream.push({
          id: e.fromId,
          title: peer?.title ?? "关联事项",
          hasTitle: Boolean(peer?.title),
          status: peer?.status,
          reason: e.reason,
          source: e.source,
        });
      } else if (
        e.kind === "blocks" &&
        e.fromId === workId &&
        !seenDown.has(e.toId)
      ) {
        seenDown.add(e.toId);
        const peer = worksById.get(e.toId);
        downstream.push({
          id: e.toId,
          title: peer?.title ?? "关联事项",
          hasTitle: Boolean(peer?.title),
          status: peer?.status,
          reason: e.reason,
          source: e.source,
        });
      } else if (e.kind === "contradicts" || e.kind === "supersedes") {
        const peerId = e.fromId === workId ? e.toId : e.fromId;
        const key = `${e.kind}:${peerId}`;
        if (!seenConf.has(key)) {
          seenConf.add(key);
          const peer = worksById.get(peerId);
          conflicts.push({
            id: peerId,
            title: peer?.title ?? "关联事项",
            hasTitle: Boolean(peer?.title),
            kind: e.kind,
            fromId: e.fromId,
            toId: e.toId,
            reason: e.reason,
            source: e.source,
          });
        }
      }
    }
    return { upstream, downstream, conflicts };
  }, [mergedEdges, workId, worksById]);

  const performHomeWorkAction = async (
    req: WorkActionRequest,
    successNotice?: string,
  ) => {
    if (!bridge.performWorkAction || busyAction) return null;
    const targetNodeId = nodeIdRef.current;
    setBusyAction(`action:${req.action}`);
    setError(null);
    try {
      const res = await bridge.performWorkAction(targetNodeId, req);
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return null;
      if (!res.ok) {
        if (
          res.code === "INTENTIONAL_FRICTION_REQUIRED" &&
          work &&
          onRequestFriction &&
          (req.action === "approve" ||
            req.action === "land_integration" ||
            req.action === "compost" ||
            req.action === "supersede" ||
            req.action === "resolve_conflict")
        ) {
          onRequestFriction(req.action, work, card ?? undefined, {
            ...(req.resolution ? { resolution: req.resolution } : {}),
            ...(res.requiredChecklist
              ? { explicitChecklist: res.requiredChecklist }
              : {}),
            ...(req.toStatus ? { toStatus: req.toStatus } : {}),
            ...(typeof req.commitInPlace === "boolean"
              ? { commitInPlace: req.commitInPlace }
              : {}),
            ...(req.commitPaths !== undefined
              ? { commitPaths: req.commitPaths }
              : {}),
            ...(req.commitMessage ? { commitMessage: req.commitMessage } : {}),
          });
          return null;
        }
        if (
          res.code === "WORKSPACE_MOUNT_REQUIRED" &&
          req.action === "approve" &&
          work?.status === "plan_review"
        ) {
          if (hostWorkspaces.length > 0) {
            setHandoffCwdPicker({
              open: true,
              mode: "approve",
              pendingApproveOpts: {
                ...(req.isolation ? { isolation: req.isolation } : {}),
              },
            });
            setError(null);
          } else {
            setError(res.error ?? "请先关联一个工作目录后再批准定稿并入列");
            setMountPickerOpen(true);
          }
          return null;
        }
        setError(res.error ?? "执行操作失败");
        return null;
      }
      const integrationRes = res.result?.integrationResult;
      let resolvedNotice = successNotice;
      if (integrationRes) {
        switch (integrationRes.outcome) {
          case "landed":
            resolvedNotice = integrationRes.message ?? "已确认通过并合入主分支";
            break;
          case "committed_in_place":
            resolvedNotice = integrationRes.message ?? "已确认通过并提交归属改动";
            break;
          case "awaiting_landing":
            resolvedNotice =
              integrationRes.message ?? "工作区存在待确认改动，请核对后再提交";
            break;
          case "attribution_triggered":
            resolvedNotice =
              integrationRes.message ?? "已触发工作区文件级归因与清脏回合";
            break;
          case "merge_conflict":
            resolvedNotice =
              integrationRes.message ?? "与目标分支存在合并冲突，已保留隔离环境现场";
            break;
          case "rebase_triggered":
            resolvedNotice =
              integrationRes.message ?? "检测到冲突，已触发隔离变基与重测";
            break;
          case "kept_branch":
            resolvedNotice = integrationRes.message ?? "已确认通过并保留隔离分支";
            break;
          default:
            break;
        }
      }
      if (resolvedNotice) setNotice(resolvedNotice);
      await loadDetail({ silent: true });
      await onUpdated?.();
      return res.result ?? null;
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const handleApproveWork = (opts?: WorkApproveUiOptions) => {
    if (!work || busyAction) return;
    if (work.status === "plan_review" || work.status === "shaping") {
      const explicitIsolation =
        opts?.isolation ??
        (supportsIsolatedCheckout
          ? resolveDefaultIsolateChecked(work, supportsIsolatedCheckout)
            ? "isolated"
            : "in_place"
          : undefined);
      const chosenCwd = (opts?.cwd?.trim() || effectiveWorkCwd || "").trim();
      const needsWorkspace =
        !work.workspaceMountId &&
        !chosenCwd &&
        work.cadence === "once" &&
        work.traits?.researchOnly !== true;
      if (needsWorkspace) {
        if (hostWorkspaces.length > 0) {
          setHandoffCwdPicker({
            open: true,
            mode: "approve",
            pendingApproveOpts: explicitIsolation
              ? { isolation: explicitIsolation }
              : undefined,
          });
          setError(null);
        } else {
          setError("请先关联一个工作目录后再批准定稿并入列");
          setMountPickerOpen(true);
        }
        return;
      }
      setHandoffCwdPicker({ open: false });
      void performHomeWorkAction(
        {
          workId: work.id,
          action: "approve",
          ...(explicitIsolation ? { isolation: explicitIsolation } : {}),
          ...(chosenCwd && !work.workspaceMountId ? { cwd: chosenCwd } : {}),
        },
        "方案已批准定稿，进入就绪缓冲池排队执行",
      );
      return;
    }
    const isConflict = card?.kind === "conflict";
    const commitOpts = commitInPlace
      ? {
          commitInPlace: true as const,
          ...(commitMessage.trim() ? { commitMessage: commitMessage.trim() } : {}),
        }
      : {};
    if (requiresApproveFriction(work, card) && onRequestFriction) {
      onRequestFriction(
        isConflict ? "resolve_conflict" : "approve",
        work,
        card ?? undefined,
        isConflict
          ? { resolution: "supersede_peer", ...commitOpts }
          : Object.keys(commitOpts).length > 0
            ? commitOpts
            : undefined,
      );
      return;
    }
    void performHomeWorkAction(
      {
        workId: work.id,
        action: "approve",
        ...commitOpts,
      },
      "已确认通过并归档完成",
    );
  };

  const handleStatusChange = async (nextStatus: WorkStatus) => {
    if (!work || busyAction) return;
    if (
      nextStatus === "done" &&
      work.status !== "done" &&
      requiresApproveFriction(work, card)
    ) {
      const isConflict = card?.kind === "conflict";
      if (onRequestFriction) {
        onRequestFriction(
          isConflict ? "resolve_conflict" : "approve",
          work,
          card ?? undefined,
          isConflict
            ? { resolution: "supersede_peer" }
            : work.status !== "review"
              ? { toStatus: "done" }
              : undefined,
        );
        return;
      }
      await performHomeWorkAction(
        {
          workId: work.id,
          action: isConflict ? "resolve_conflict" : "approve",
          ...(isConflict
            ? { resolution: "supersede_peer" as const }
            : work.status !== "review"
              ? { toStatus: "done" as const }
              : {}),
        },
        "已确认通过并归档完成",
      );
      return;
    }
    if (!bridge.updateWork) return;
    const targetNodeId = nodeIdRef.current;
    setBusyAction("status");
    setError(null);
    try {
      const res = await bridge.updateWork(targetNodeId, {
        workId: work.id,
        status: nextStatus,
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok) {
        setError(res.error ?? "更新状态失败");
        return;
      }
      setNotice(`已更新状态为「${WORK_STATUS_LABEL[nextStatus]}」`);
      await loadDetail({ silent: true });
      await onUpdated?.();
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const handleSendBackSubmit = async (
    payload: WorkSendBackSubmitPayload,
  ): Promise<WorkSendBackResult> => {
    if (!work || !bridge.performWorkAction) {
      return { ok: false, error: "当前节点不支持退回操作" };
    }
    const targetNodeId = nodeIdRef.current;
    setBusyAction("redirect");
    setError(null);
    try {
      const res = await bridge.performWorkAction(targetNodeId, {
        workId: work.id,
        action: "redirect",
        toStatus: payload.toStatus,
        note: payload.note,
        ...(payload.criterion ? { criterion: payload.criterion } : {}),
        dispatchFollowup: payload.dispatchFollowup,
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) {
        return { ok: true };
      }
      if (!res.ok) {
        return { ok: false, error: res.error ?? "退回失败" };
      }
      const deliveredSid = res.result?.deliveredToSessionId;
      const followupErr = res.result?.followupError;
      if (followupErr) {
        setNotice(
          `已退回至「${WORK_STATUS_LABEL[payload.toStatus]}」，但主对话投递提示：${followupErr}`,
        );
      } else if (deliveredSid) {
        setNotice(
          payload.toStatus === "shaping"
            ? "已退回「立项」并自动送入主对话重议方案"
            : "已退回「执行」并自动送入主对话继续修改",
        );
      } else {
        setNotice(`已退回至「${WORK_STATUS_LABEL[payload.toStatus]}」并记录反馈`);
      }
      await loadDetail({ silent: true });
      await onUpdated?.();
      return {
        ok: true,
        deliveredToSessionId: deliveredSid,
        followupError: followupErr,
      };
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const handleSaveSpec = async (nextSpec: string) => {
    if (!work || !bridge.updateWork || busyAction) return;
    const targetNodeId = nodeIdRef.current;
    setBusyAction("spec");
    setError(null);
    try {
      const res = await bridge.updateWork(targetNodeId, {
        workId: work.id,
        livingSpec: nextSpec,
        lockSpec: true,
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok) {
        setError(res.error ?? "保存方案说明失败");
        return;
      }
      setNotice("已保存并锁定你的修改，助手不会自动覆盖");
      await loadDetail({ silent: true });
      await onUpdated?.();
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const handleUnlockSpec = async () => {
    if (!work || !bridge.updateWork || busyAction) return;
    const targetNodeId = nodeIdRef.current;
    setBusyAction("unlock");
    setError(null);
    try {
      const res = await bridge.updateWork(targetNodeId, {
        workId: work.id,
        lockSpec: false,
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok) {
        setError(res.error ?? "解除锁定失败");
        return;
      }
      setNotice("已解除锁定，助手可以继续协助更新方案说明");
      await loadDetail({ silent: true });
      await onUpdated?.();
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const handleAddChildWork = async (title: string) => {
    if (!work || !title.trim() || !bridge.createWork || addingChild) return;
    const targetNodeId = nodeIdRef.current;
    setAddingChild(true);
    setError(null);
    try {
      const res = await bridge.createWork(targetNodeId, {
        title: title.trim(),
        parentId: work.id,
        projectKey: work.projectKey,
        skipDedup: true,
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok) {
        setError(res.error ?? "添加子事项失败");
        return;
      }
      await loadDetail({ silent: true });
      await onUpdated?.();
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setAddingChild(false);
      }
    }
  };

  const handleMountDir = async (
    rootPath: string,
    explicitDriver?: "git" | "folder",
  ) => {
    const clean = rootPath.trim();
    if (!work || !clean || !bridge.mountWorkWorkspace || busyAction) return;
    const targetNodeId = nodeIdRef.current;
    const matchedWs = hostWorkspaces.find((ws) =>
      sameWorkspacePath(ws.cwd, clean),
    );
    const detectedDriver: "git" | "folder" | undefined =
      explicitDriver ??
      (matchedWs ? (matchedWs.isGitRepo ? "git" : "folder") : undefined);
    setBusyAction("mount");
    setError(null);
    try {
      const res = await bridge.mountWorkWorkspace(targetNodeId, {
        workId: work.id,
        op: "mount",
        ...(detectedDriver ? { driver: detectedDriver } : {}),
        rootPath: clean,
        ...(matchedWs?.project ? { projectKey: matchedWs.project } : {}),
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok) {
        setError(res.error ?? "关联目录失败");
        return;
      }
      const mountedRootPath = res.result?.mount?.rootPath?.trim() || clean;
      const alreadyRegistered =
        Boolean(matchedWs) ||
        hostWorkspaces.some((ws) =>
          sameWorkspacePath(ws.cwd, mountedRootPath),
        );
      if (!alreadyRegistered && typeof bridge.createWorkspace === "function") {
        await bridge
          .createWorkspace(targetNodeId, mountedRootPath)
          .catch(() => null);
      }
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      setMountPickerOpen(false);
      setMountPathInput("");
      setNotice(`已关联目录：${mountedRootPath}`);
      await loadDetail({ silent: true });
      await onUpdated?.();
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const handleUnmountDir = async () => {
    if (!work || !bridge.mountWorkWorkspace || busyAction) return;
    const targetNodeId = nodeIdRef.current;
    setBusyAction("unmount");
    setError(null);
    try {
      const res = await bridge.mountWorkWorkspace(targetNodeId, {
        workId: work.id,
        op: "unmount",
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok) {
        setError(res.error ?? "取消关联失败");
        return;
      }
      setNotice("已取消工作目录关联");
      await loadDetail({ silent: true });
      await onUpdated?.();
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const handleDispatchWork = async (opts?: WorkHandoffDispatchOptions) => {
    if (!work || !bridge.dispatchWork || busyAction) return;
    const targetNodeId = nodeIdRef.current;
    const targetCwd = (opts?.cwd?.trim() || effectiveWorkCwd || "").trim();
    if (!targetCwd) {
      if (hostWorkspaces.length > 0) {
        setHandoffCwdPicker({ open: true, pendingOpts: opts });
        setError(null);
      } else {
        setError("请先关联一个工作目录后再移交执行");
        setMountPickerOpen(true);
      }
      return;
    }
    setHandoffCwdPicker({ open: false });
    const targetRoleId = opts?.roleId ?? "orchestrator";
    const matchedDispatchWs = hostWorkspaces.find((ws) =>
      sameWorkspacePath(ws.cwd, targetCwd),
    );
    const targetSupportsIso =
      matchedDispatchWs?.isGitRepo !== undefined
        ? matchedDispatchWs.isGitRepo === true
        : supportsIsolatedCheckout;
    const hasExplicitIsolation =
      opts?.isolation !== undefined || opts?.createWorktree !== undefined;
    const useIsolated =
      targetRoleId === "orchestrator"
        ? hasExplicitIsolation
          ? opts?.isolation === "isolated" || opts?.createWorktree === true
          : resolveDefaultIsolateChecked(work, targetSupportsIso)
        : false;
    const dispatchProjectKey =
      work.projectKey?.trim() || matchedDispatchWs?.project || undefined;
    setBusyAction("dispatch");
    setError(null);
    try {
      const res = await bridge.dispatchWork(targetNodeId, {
        workId: work.id,
        title: work.title,
        ...(dispatchProjectKey ? { projectKey: dispatchProjectKey } : {}),
        cwd: targetCwd,
        roleId: targetRoleId,
        isolation: useIsolated ? "isolated" : "in_place",
        createWorktree: useIsolated,
        planFirst: targetRoleId === "planner",
        ...(opts?.handoffFromSessionId
          ? { handoffFromSessionId: opts.handoffFromSessionId }
          : {}),
        ...(opts?.handoffSummary
          ? { handoffSummary: opts.handoffSummary }
          : {}),
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok) {
        setError(res.error ?? "移交执行失败");
        return;
      }
      const roleLabel = formatWorkRoleLabel(targetRoleId, effectiveRolesCatalog);
      setNotice(`已移交「${roleLabel}」会话处理`);
      await loadDetail({ silent: true });
      await onUpdated?.();
      const createdSessionId = res.data?.sessionId;
      if (
        createdSessionId &&
        opts?.openSessionAfterDispatch !== false
      ) {
        openSession(createdSessionId);
      }
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const handleAddEdge = async () => {
    if (!work || !edgeTargetId || !bridge.mutateWorkEdge || busyAction) return;
    const targetNodeId = nodeIdRef.current;
    const fromId =
      edgeDirection === "upstream" ? (edgeTargetId as WorkId) : work.id;
    const toId =
      edgeDirection === "upstream" ? work.id : (edgeTargetId as WorkId);
    setBusyAction("edge_add");
    setError(null);
    try {
      const res = await bridge.mutateWorkEdge(targetNodeId, {
        op: "add",
        fromId,
        toId,
        kind: edgeKind,
        ...(edgeReason.trim() ? { reason: edgeReason.trim() } : {}),
        source: "human",
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok) {
        setError(res.error ?? "添加依赖关系失败");
        return;
      }
      setEdgeFormOpen(false);
      setEdgeReason("");
      setNotice("已添加关联关系");
      await loadDetail({ silent: true });
      await onUpdated?.();
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const handleRemoveEdge = async (
    fromId: WorkId,
    toId: WorkId,
    kind: WorkEdgeKind,
  ) => {
    if (!bridge.mutateWorkEdge || busyAction) return;
    const targetNodeId = nodeIdRef.current;
    setBusyAction(`edge_rm:${fromId}:${toId}:${kind}`);
    setError(null);
    try {
      const res = await bridge.mutateWorkEdge(targetNodeId, {
        op: "remove",
        fromId,
        toId,
        kind,
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok) {
        setError(res.error ?? "移除关系失败");
        return;
      }
      setNotice("已移除关联关系");
      await loadDetail({ silent: true });
      await onUpdated?.();
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const handleInheritToNew = async () => {
    if (!work || !bridge.createWork || !bridge.performWorkAction || busyAction) {
      return;
    }
    const targetNodeId = nodeIdRef.current;
    setBusyAction("inherit");
    setError(null);
    try {
      const created = await bridge.createWork(targetNodeId, {
        title: `延续：${work.title}`,
        projectKey: work.projectKey,
        skipDedup: true,
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!created.ok || !created.result?.work) {
        setError(created.error ?? "创建继承事项失败");
        return;
      }
      const nextWork = created.result.work;
      const res = await bridge.performWorkAction(targetNodeId, {
        workId: nextWork.id,
        action: "inherit",
        sourceWorkId: work.id,
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok) {
        setError(res.error ?? "复用经验失败");
        return;
      }
      setNotice(`已复用经验并创建「${nextWork.title}」`);
      await onUpdated?.();
      onSelectWork(nextWork.id);
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const recommendedRoleId = useMemo(
    () => resolveRecommendedRoleIdForWork(work, effectiveRolesCatalog),
    [effectiveRolesCatalog, work],
  );
  const recommendedRoleLabel = useMemo(
    () => formatWorkRoleLabel(recommendedRoleId, effectiveRolesCatalog),
    [effectiveRolesCatalog, recommendedRoleId],
  );
  const boundTopLevelSessionItems = useMemo(
    () =>
      topLevelBoundSessions
        .map((row) => row.session)
        .filter((s): s is SessionItem => Boolean(s)),
    [topLevelBoundSessions],
  );

  const handleCreateBoundSession = async (explicitRoleId?: string | null) => {
    if (!work || busyAction) return;
    const targetNodeId = nodeIdRef.current;
    const chosenRoleId =
      explicitRoleId?.trim() || recommendedRoleId;
    setNewSessionRoleMenuOpen(false);
    setBusyAction("create_session");
    setError(null);
    try {
      if (onCreateWorkSession) {
        await onCreateWorkSession(
          work,
          effectiveWorkCwd ?? detail?.linkedCwd ?? null,
          targetNodeId,
          chosenRoleId,
        );
        return;
      }
      const matchedWs =
        hostWorkspaces.find(
          (ws) =>
            (detail?.linkedCwd &&
              sameWorkspacePath(ws.cwd, detail.linkedCwd)) ||
            (work.projectKey &&
              ws.project.toLowerCase() === work.projectKey.toLowerCase()),
        ) ?? hostWorkspaces[0];
      const created = await bridge.createSession(
        targetNodeId,
        matchedWs?.id,
        undefined,
        { pendingWorkId: work.id, roleId: chosenRoleId },
      );
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!created) {
        setError("创建新对话失败，请稍后重试");
        return;
      }
      await onUpdated?.();
      if (onSelectSession) {
        onSelectSession(created.id, targetNodeId);
      } else {
        await bridge.selectSession(created.id, { hostId: targetNodeId });
      }
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const handleBindSession = async (sessionId: string) => {
    if (!work || !bridge.bindSessionToWork || busyAction) return;
    const targetNodeId = nodeIdRef.current;
    setBusyAction(`bind:${sessionId}`);
    setError(null);
    try {
      const res = await bridge.bindSessionToWork(targetNodeId, {
        action: "bind",
        sessionId,
        workId: work.id,
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok) {
        setError(res.error ?? "关联对话失败");
        return;
      }
      setBindPickerOpen(false);
      await onUpdated?.();
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const handleUnbindSession = async (sessionId: string) => {
    if (!bridge.bindSessionToWork || busyAction) return;
    const targetNodeId = nodeIdRef.current;
    setBusyAction(`unbind:${sessionId}`);
    setError(null);
    try {
      const res = await bridge.bindSessionToWork(targetNodeId, {
        action: "unbind",
        sessionId,
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok) {
        setError(res.error ?? "解除关联失败");
        return;
      }
      await onUpdated?.();
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const openSession = (sid: string) => {
    if (onSelectSession) {
      onSelectSession(sid, nodeId);
    } else {
      void bridge.selectSession(sid, { hostId: nodeId });
    }
  };

  const childrenWorks = detail?.children ?? [];
  const acceptanceChecks =
    detail?.acceptanceChecks ?? card?.l2.acceptanceChecks;
  const rawLinkedCwd = detail?.linkedCwd ?? detail?.mount?.rootPath ?? null;
  const linkedCwd =
    rawLinkedCwd && !isInternalMetisControlCwd(rawLinkedCwd)
      ? rawLinkedCwd
      : null;
  const runsCount = detail?.runs.length ?? 0;

  const worktreeCtx = useMemo(
    () =>
      work
        ? resolveWorkWorktreeContext({
            nodeId,
            work,
            leases: detail?.leases ?? work.activeLeases,
            boundSessions: topLevelBoundSessions
              .map((r) => r.session)
              .filter((s): s is SessionItem => Boolean(s)),
            gitStatusByCwd: snapshot?.gitStatusByCwd,
            worktreesByRepo: snapshot?.worktreesByRepo,
          })
        : null,
    [
      detail?.leases,
      nodeId,
      snapshot?.gitStatusByCwd,
      snapshot?.worktreesByRepo,
      topLevelBoundSessions,
      work,
    ],
  );
  const worktreeBusySessions = useMemo(
    () =>
      worktreeCtx
        ? sessions.filter(
            (s) =>
              s.hostId === nodeId &&
              !s.archived &&
              s.cwd?.trim() === worktreeCtx.worktreePath &&
              (s.status === "running" ||
                s.status === "approval" ||
                s.status === "question"),
          )
        : [],
    [nodeId, sessions, worktreeCtx],
  );
  const worktreeIdleSessionsCount = useMemo(
    () =>
      worktreeCtx
        ? sessions.filter(
            (s) =>
              s.hostId === nodeId &&
              !s.archived &&
              s.cwd?.trim() === worktreeCtx.worktreePath &&
              s.status !== "running" &&
              s.status !== "approval" &&
              s.status !== "question",
          ).length
        : 0,
    [nodeId, sessions, worktreeCtx],
  );
  const worktreeHostName = useMemo(
    () =>
      snapshot?.hosts.find((h) => h.id === nodeId)?.name ?? nodeId ?? "本机",
    [nodeId, snapshot?.hosts],
  );

  const edgeDirectionOptions = useMemo(
    () => [
      { value: "upstream" as const, label: "前置（阻塞我）" },
      { value: "downstream" as const, label: "下游（我阻塞）" },
    ],
    [],
  );
  const edgeKindOptions = useMemo(
    () => [
      { value: "blocks" as WorkEdgeKind, label: "阻塞" },
      { value: "relates_to" as WorkEdgeKind, label: "关联" },
      { value: "contradicts" as WorkEdgeKind, label: "分歧" },
    ],
    [],
  );
  const edgeTargetOptions = useMemo(
    () => [
      { value: "", label: "选择关联事项…" },
      ...allWorks
        .filter((w) => w.id !== work?.id)
        .map((w) => ({ value: w.id, label: w.title })),
    ],
    [allWorks, work?.id],
  );

  const crumbProject = work?.projectKey?.trim() || workspaces[0] || "";
  const isBusy = busyAction !== null;

  const openInspectorTarget =
    work && effectiveWorkCwd && onOpenWorkInspector
      ? () =>
          onOpenWorkInspector({
            hostId: nodeId,
            cwd: effectiveWorkCwd,
            project: work.projectKey ?? undefined,
            tab: supportsDiff ? "diff" : "files",
          })
      : undefined;

  const sectionOrder = work ? getStageSectionOrder(work.status) : [];

  const renderOrderedMainSection = (key: (typeof sectionOrder)[number]) => {
    if (!work) return null;
    if (key === "acceptance") {
      return (
        <WorkAcceptanceSection
          key="acceptance"
          work={work}
          acceptanceChecks={acceptanceChecks}
          busy={isBusy}
          onJumpArtifact={(artId) =>
            setFocusedArt((prev) => ({
              id: artId,
              nonce: (prev?.nonce ?? 0) + 1,
            }))
          }
          onFlagCriterion={(text) =>
            setSendBackModal({ open: true, mode: "active", criterion: text })
          }
        />
      );
    }
    if (key === "artifacts") {
      return (
        <WorkStageArtifactsSection
          key="artifacts"
          nodeId={nodeId}
          work={work}
          card={card}
          artifacts={detail?.artifacts}
          runsCount={runsCount}
          effectiveCwd={effectiveWorkCwd}
          supportsDiff={supportsDiff}
          focusedArtifactId={focusedArt?.id ?? null}
          focusedArtifactNonce={focusedArt?.nonce ?? 0}
          onOpenInspector={openInspectorTarget}
          onOpenFile={handleOpenWorkFile}
          onSelectSession={(sid) => openSession(sid)}
          onSendBackFinding={(reason) =>
            setSendBackModal({ open: true, mode: "active", criterion: reason })
          }
          resolveImageSrc={workImageResolver}
        />
      );
    }
    if (key === "subitems") {
      return (
        <WorkSubitemsSection
          key="subitems"
          workId={work.id}
          childrenWorks={childrenWorks}
          onSelectWork={onSelectWork}
          onAddChildWork={bridge.createWork ? handleAddChildWork : undefined}
          addingChild={addingChild}
        />
      );
    }
    return (
      <WorkSpecSection
        key="spec"
        nodeId={nodeId}
        effectiveCwd={effectiveWorkCwd}
        work={work}
        artifacts={detail?.artifacts}
        fallbackProse={card?.l2.rationale || work.summary || ""}
        allowEdit={Boolean(bridge.updateWork)}
        busy={busyAction === "spec" || busyAction === "unlock"}
        onSaveSpec={handleSaveSpec}
        onUnlockSpec={handleUnlockSpec}
        onOpenFile={handleOpenWorkFile}
        resolveImageSrc={workImageResolver}
      />
    );
  };

  return (
    <div className="bridge-home-view" data-testid="work-item-home-view">
      {/* 1. Top 44px Breadcrumb Header */}
      <header className="work-header bridge-home-header">
        <nav
          className="work-header-left bridge-home-crumbs"
          aria-label="事项层级导航"
          data-testid="work-home-breadcrumb"
        >
          <button
            type="button"
            className="bridge-back-btn"
            onClick={onBack}
            data-testid="work-home-back"
          >
            <ArrowLeft size={13} aria-hidden="true" />
            <span>全局总览</span>
          </button>
          <span className="bridge-lineage-sep" aria-hidden="true">
            ›
          </span>
          {crumbProject && onFocusProjectInGraph ? (
            <button
              type="button"
              className="bridge-home-crumb-ws is-link"
              onClick={() => onFocusProjectInGraph(crumbProject)}
              title={`在全局图谱中聚焦项目「${crumbProject}」`}
              data-testid="work-home-crumb-project"
            >
              {crumbProject}
            </button>
          ) : (
            <span className="bridge-home-crumb-ws">
              {crumbProject || "未绑定目录"}
            </span>
          )}
          <span className="bridge-lineage-sep" aria-hidden="true">
            ›
          </span>
          <h2 className="work-head-title bridge-home-crumb-title">
            {work?.title ?? "加载中…"}
          </h2>
        </nav>

        <div className="work-header-right">
          {work &&
            (() => {
              const headerAction = resolveWorkStagePrimaryAction({
                work,
                boundTopLevelSessions: boundTopLevelSessionItems,
                rolesCatalog: effectiveRolesCatalog,
                isConflict: card?.kind === "conflict",
                supportsIsolatedCheckout,
                hasConcurrentInPlaceWritePeer,
                surface: "surface",
              });

              if (
                (headerAction.kind === "handoff_execute" ||
                  headerAction.kind === "retry_execute" ||
                  headerAction.kind === "start_planning") &&
                bridge.dispatchWork
              ) {
                return (
                  <>
                    <button
                      type="button"
                      className="work-btn work-btn-sm work-btn-primary"
                      disabled={isBusy}
                      onClick={() =>
                        void handleDispatchWork({
                          roleId: headerAction.targetRoleId ?? "orchestrator",
                          openSessionAfterDispatch: true,
                        })
                      }
                      data-testid="work-home-dispatch-btn"
                    >
                      <Play size={11} aria-hidden="true" />
                      <span>
                        {busyAction === "dispatch"
                          ? "移交中…"
                          : headerAction.label}
                      </span>
                    </button>
                    {headerAction.secondaryKind === "enter_session" &&
                      headerAction.secondarySessionId && (
                        <button
                          type="button"
                          className="work-btn work-btn-sm work-btn-secondary"
                          onClick={() =>
                            openSession(headerAction.secondarySessionId!)
                          }
                          data-testid="work-home-enter-main-session"
                        >
                          <span>{headerAction.secondaryLabel}</span>
                        </button>
                      )}
                  </>
                );
              }

              if (
                headerAction.kind === "enter_session" &&
                headerAction.sessionId
              ) {
                return (
                  <button
                    type="button"
                    className="work-btn work-btn-sm work-btn-primary"
                    onClick={() => openSession(headerAction.sessionId!)}
                    title={`进入顶层主对话：${primaryTopLevelSession?.title ?? ""}`}
                    data-testid="work-home-enter-main-session"
                  >
                    <span>{headerAction.label}</span>
                  </button>
                );
              }

              if (headerAction.kind === "submit_review") {
                const targetSt = headerAction.targetStatus ?? "plan_review";
                return (
                  <>
                    <button
                      type="button"
                      className="work-btn work-btn-sm work-btn-primary"
                      disabled={isBusy}
                      onClick={() =>
                        void performHomeWorkAction(
                          {
                            workId: work.id,
                            action: "transition",
                            toStatus: targetSt,
                          },
                          `已流转至「${WORK_STATUS_LABEL[targetSt]}」`,
                        )
                      }
                      data-testid="work-home-submit-review-btn"
                    >
                      <span>{headerAction.label}</span>
                    </button>
                    {headerAction.secondaryKind === "enter_session" &&
                      headerAction.secondarySessionId && (
                        <button
                          type="button"
                          className="work-btn work-btn-sm work-btn-secondary"
                          onClick={() =>
                            openSession(headerAction.secondarySessionId!)
                          }
                          data-testid="work-home-enter-main-session"
                        >
                          <span>{headerAction.secondaryLabel}</span>
                        </button>
                      )}
                  </>
                );
              }

              if (headerAction.kind === "approve") {
                return (
                  <>
                    {!resolveWorkInPlaceAwaitingState(work) && (
                      <button
                        type="button"
                        className="work-btn work-btn-sm work-btn-primary"
                        disabled={isBusy}
                        onClick={() => handleApproveWork()}
                        data-testid="work-home-approve-btn"
                      >
                        <Check size={12} aria-hidden="true" />
                        <span>{headerAction.label || "确认通过"}</span>
                      </button>
                    )}
                    {headerAction.secondaryKind === "enter_session" &&
                      headerAction.secondarySessionId && (
                        <button
                          type="button"
                          className="work-btn work-btn-sm work-btn-secondary"
                          onClick={() =>
                            openSession(headerAction.secondarySessionId!)
                          }
                          data-testid="work-home-enter-main-session"
                        >
                          <span>{headerAction.secondaryLabel}</span>
                        </button>
                      )}
                  </>
                );
              }

              if (headerAction.kind === "auditing_status") {
                return headerAction.secondaryKind === "enter_session" &&
                  headerAction.secondarySessionId ? (
                  <button
                    type="button"
                    className="work-btn work-btn-sm work-btn-secondary"
                    onClick={() => openSession(headerAction.secondarySessionId!)}
                    data-testid="work-home-enter-audit-session"
                  >
                    <span>{headerAction.secondaryLabel}</span>
                  </button>
                ) : null;
              }

              if (primaryTopLevelSession) {
                return (
                  <button
                    type="button"
                    className="work-btn work-btn-sm work-btn-primary"
                    onClick={() => openSession(primaryTopLevelSession.id)}
                    title={`进入顶层主对话：${primaryTopLevelSession.title}`}
                    data-testid="work-home-enter-main-session"
                  >
                    <span>进入主对话 →</span>
                  </button>
                );
              }
              return null;
            })()}

          {openInspectorTarget && (
            <button
              type="button"
              className="work-btn work-btn-sm work-btn-secondary"
              onClick={openInspectorTarget}
              title={
                supportsDiff
                  ? `直接审阅 ${effectiveWorkCwd} 的文件与改动`
                  : `直接浏览 ${effectiveWorkCwd} 的文件`
              }
              data-testid="work-home-open-inspector"
            >
              {supportsDiff ? (
                <FileDiff size={12} aria-hidden="true" />
              ) : (
                <FileText size={12} aria-hidden="true" />
              )}
              <span>{supportsDiff ? "查看文件与 Diff" : "查看文件"}</span>
            </button>
          )}

          {work && onAskMetis && (
            <button
              type="button"
              className="work-btn work-btn-sm work-btn-secondary"
              onClick={() => onAskMetis(work)}
              data-testid="work-home-ask-metis"
            >
              <Sparkles size={12} aria-hidden="true" />
              <span>问 Metis</span>
            </button>
          )}

          {/* Overflow ··· menu: manual status override, dispatch, refresh, supersede/compost */}
          <div className="work-stage-more-wrap" ref={moreMenuRef}>
            <button
              type="button"
              className="work-icon-btn"
              aria-label="更多事项操作"
              aria-expanded={moreMenuOpen}
              aria-haspopup="menu"
              onClick={() => setMoreMenuOpen((v) => !v)}
              data-testid="work-home-more-btn"
            >
              <MoreHorizontal size={14} />
            </button>

            {moreMenuOpen && work && (
              <div
                className="work-stage-more-menu work-home-more-menu"
                role="menu"
                data-testid="work-home-more-menu"
              >
                <div className="work-stage-menu-group-label">手动调整状态</div>
                <div className="wk-home-status-override-grid">
                  {BRIDGE_EDITABLE_STATUSES.map((st) => (
                    <button
                      key={st}
                      type="button"
                      role="menuitemradio"
                      aria-checked={work.status === st}
                      className={`work-stage-autonomy-btn${
                        work.status === st ? " is-active" : ""
                      }`}
                      disabled={isBusy}
                      onClick={() => {
                        setMoreMenuOpen(false);
                        void handleStatusChange(st);
                      }}
                      data-testid={`work-home-status-opt-${st}`}
                    >
                      {WORK_STATUS_LABEL[st]}
                    </button>
                  ))}
                </div>
                <div className="work-stage-menu-sep" />
                {!isWorkTerminal(work.status) &&
                  bridge.dispatchWork &&
                  primaryTopLevelSession && (
                    <button
                      type="button"
                      role="menuitem"
                      className="work-stage-menu-item"
                      disabled={isBusy}
                      onClick={() => {
                        setMoreMenuOpen(false);
                        void handleDispatchWork();
                      }}
                      data-testid="work-home-dispatch-btn"
                    >
                      <Play size={12} aria-hidden="true" />
                      <span>派发后台执行</span>
                    </button>
                  )}
                <button
                  type="button"
                  role="menuitem"
                  className="work-stage-menu-item"
                  disabled={loading}
                  onClick={() => {
                    setMoreMenuOpen(false);
                    void loadDetail();
                  }}
                >
                  <RefreshCw size={12} className={loading ? "spin" : ""} aria-hidden="true" />
                  <span>刷新事项主页</span>
                </button>
                {onRequestFriction &&
                  work.status !== "composted" &&
                  work.status !== "superseded" && (
                    <>
                      <div className="work-stage-menu-sep" />
                      <button
                        type="button"
                        role="menuitem"
                        className="work-stage-menu-item"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          onRequestFriction("supersede", work, card ?? undefined);
                        }}
                      >
                        <RotateCcw size={12} aria-hidden="true" />
                        <span>替换为新方案</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="work-stage-menu-item is-danger"
                        onClick={() => {
                          setMoreMenuOpen(false);
                          onRequestFriction("compost", work, card ?? undefined);
                        }}
                      >
                        <Archive size={12} aria-hidden="true" />
                        <span>放弃并归档</span>
                      </button>
                    </>
                  )}
              </div>
            )}
          </div>
        </div>
      </header>

      {/* 2. Shared Calm 5-Step Stage Bar (Replaces legacy top <select>) */}
      {work && (
        <WorkStageBar
          work={work}
          variant="page"
          acceptanceChecks={acceptanceChecks}
          childrenWorks={childrenWorks}
          artifactCount={detail?.artifacts.length ?? 0}
          runsCount={runsCount}
          busy={isBusy}
          boundTopLevelSessions={boundTopLevelSessionItems}
          rolesCatalog={effectiveRolesCatalog}
          supportsIsolatedCheckout={supportsIsolatedCheckout}
          hasConcurrentInPlaceWritePeer={hasConcurrentInPlaceWritePeer}
          onApprove={
            resolveWorkInPlaceAwaitingState(work) ? undefined : handleApproveWork
          }
          onOpenSendBack={(mode) =>
            setSendBackModal({ open: true, mode, criterion: null })
          }
          onTransition={(nextStatus) =>
            void performHomeWorkAction(
              { workId: work.id, action: "transition", toStatus: nextStatus },
              `已流转至「${WORK_STATUS_LABEL[nextStatus]}」`,
            )
          }
          onDispatch={bridge.dispatchWork ? () => void handleDispatchWork() : undefined}
          onHandoffDispatch={
            bridge.dispatchWork ? (opts) => handleDispatchWork(opts) : undefined
          }
          onEnterSession={openSession}
          onOverrideBlock={() =>
            void performHomeWorkAction(
              {
                workId: work.id,
                action: "override_block",
                ...(incomingBlockers[0]
                  ? { blockerWorkId: incomingBlockers[0].fromId }
                  : {}),
              },
              "已忽略误阻塞并恢复推进",
            )
          }
          onReopen={() =>
            void performHomeWorkAction(
              { workId: work.id, action: "reopen", toStatus: "ready" },
              "已重新打开事项",
            )
          }
        />
      )}

      {work && (
        <WorkIntegrationStatusBanner
          work={work}
          isInPlaceGit={Boolean(
            supportsDiff &&
              !(detail?.leases ?? work.activeLeases ?? []).some(
                (l) => l.status === "active" && l.isolationKind === "git_worktree",
              ),
          )}
          busy={isBusy}
          commitInPlace={commitInPlace}
          commitMessage={commitMessage}
          onToggleCommitInPlace={setCommitInPlace}
          onChangeCommitMessage={setCommitMessage}
          onRetryLanding={() => {
            if (requiresApproveFriction(work, card) && onRequestFriction) {
              onRequestFriction("land_integration", work, card ?? undefined);
              return;
            }
            void performHomeWorkAction(
              { workId: work.id, action: "land_integration" },
              "已尝试合入主分支",
            );
          }}
          onConfirmInPlaceCommit={({ commitPaths, commitMessage: nextMsg }) => {
            if (commitPaths.length === 0) return;
            const trimmedMsg = nextMsg.trim();
            const opts = {
              commitInPlace: true as const,
              commitPaths,
              ...(trimmedMsg ? { commitMessage: trimmedMsg } : {}),
            };
            if (requiresApproveFriction(work, card) && onRequestFriction) {
              onRequestFriction("approve", work, card ?? undefined, opts);
              return;
            }
            void performHomeWorkAction(
              {
                workId: work.id,
                action: "approve",
                ...opts,
              },
              "已提交所选改动并归档完成",
            );
          }}
          onSkipInPlaceCommit={() => {
            if (requiresApproveFriction(work, card) && onRequestFriction) {
              onRequestFriction("approve", work, card ?? undefined, {
                commitInPlace: false,
              });
              return;
            }
            void performHomeWorkAction(
              {
                workId: work.id,
                action: "approve",
                commitInPlace: false,
              },
              "已仅标记完成（保留工作区改动）",
            );
          }}
          onOpenFileDiff={
            onOpenFile || (onOpenWorkInspector && effectiveWorkCwd)
              ? (relPath) => {
                  if (onOpenFile) {
                    onOpenFile(
                      { rawPath: relPath },
                      effectiveWorkCwd ? { baseCwd: effectiveWorkCwd } : undefined,
                    );
                  } else if (onOpenWorkInspector && effectiveWorkCwd) {
                    onOpenWorkInspector({
                      hostId: nodeId,
                      cwd: effectiveWorkCwd,
                      project: work.projectKey ?? undefined,
                      tab: "diff",
                    });
                  }
                }
              : undefined
          }
          onEnterSession={
            primaryTopLevelSession
              ? () => openSession(primaryTopLevelSession.id)
              : undefined
          }
        />
      )}

      {handoffCwdPicker.open && (
        <div
          className="wk-handoff-cwd-bar"
          role="region"
          aria-label={
            handoffCwdPicker.mode === "approve"
              ? "选择批准执行工作目录"
              : "选择移交执行工作目录"
          }
          data-testid="work-home-handoff-cwd-picker"
        >
          <div className="wk-handoff-cwd-head">
            <span>
              {handoffCwdPicker.mode === "approve"
                ? "该事项尚未绑定目录，请选择要批准定稿并进入执行的工作区："
                : "该事项尚未绑定目录，请选择要移交执行的工作区："}
            </span>
            <button
              type="button"
              className="work-icon-btn"
              onClick={() => setHandoffCwdPicker({ open: false })}
              aria-label="取消选择工作目录"
            >
              <X size={12} />
            </button>
          </div>
          <div className="wk-handoff-cwd-list">
            {hostWorkspaces.map((ws) => (
              <button
                key={ws.id}
                type="button"
                className="work-btn work-btn-xs work-btn-secondary"
                disabled={isBusy}
                onClick={() => {
                  if (handoffCwdPicker.mode === "approve") {
                    const selectedIsolation =
                      handoffCwdPicker.pendingApproveOpts?.isolation ??
                      (ws.isGitRepo
                        ? resolveDefaultIsolateChecked(work, true)
                          ? "isolated"
                          : "in_place"
                        : undefined);
                    handleApproveWork({
                      ...handoffCwdPicker.pendingApproveOpts,
                      ...(selectedIsolation
                        ? { isolation: selectedIsolation }
                        : {}),
                      cwd: ws.cwd,
                    });
                  } else {
                    void handleDispatchWork({
                      ...handoffCwdPicker.pendingOpts,
                      cwd: ws.cwd,
                    });
                  }
                }}
                data-testid={`work-home-handoff-ws-${ws.id}`}
              >
                <FolderGit2 size={11} aria-hidden="true" />
                <span>{ws.project}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 3. Responsive 2-Column Scroll Surface */}
      <div className="work-scroll">
        <div className="wk-home-shell">
          {notice && (
            <div
              className="work-notice-banner tone-info"
              role="status"
              data-testid="work-home-notice"
            >
              <span>{notice}</span>
            </div>
          )}
          {error && <div className="work-inline-error">{error}</div>}

          {loading && !work ? (
            <div className="work-skeleton-stack">
              <div className="work-skeleton-card" />
              <div className="work-skeleton-card short" />
            </div>
          ) : !work ? (
            <div className="work-state-panel">
              <div className="work-state-title">未找到该事项</div>
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-secondary"
                onClick={onBack}
              >
                返回全局总览
              </button>
            </div>
          ) : (
            <div className="wk-home-grid">
              {/* LEFT MAIN COLUMN: Same stage-aware priority order & shared atomic sections as Drawer */}
              <div className="wk-home-col-main" data-testid="work-home-main-col">
                <section className="wk-home-hero">
                  <h1 className="bridge-home-title">{work.title}</h1>
                  {work.summary && (
                    <p className="bridge-home-summary">{work.summary}</p>
                  )}
                  <div className="bridge-home-badges">
                    <span className={`bridge-pill-status status-${work.status}`}>
                      <WorkStatusMark status={work.status} size={12} decorative />
                      <span>{WORK_STATUS_LABEL[work.status]}</span>
                    </span>
                    {workspaces.length > 0 ? (
                      workspaces.map((ws) => (
                        <span
                          key={ws}
                          className="bridge-ws-chip"
                          data-testid="work-home-workspace-badge"
                        >
                          {ws}
                        </span>
                      ))
                    ) : (
                      <span className="bridge-ws-chip is-unmounted">
                        未绑定目录
                      </span>
                    )}
                    <span className="bridge-meta-time mono tnum">
                      更新于 {formatBridgeRelativeTime(work.updatedAt)}
                    </span>
                    {bridge.updateWork && (
                      <span
                        className="wk-sizing-picker"
                        role="group"
                        aria-label="事项体量档位"
                        data-testid="work-sizing-tier-picker"
                      >
                        {(
                          [
                            { id: "atomic", label: "微改" },
                            { id: "milestone", label: "标准" },
                            { id: "epic", label: "史诗" },
                          ] as ReadonlyArray<{ readonly id: WorkSizingTier; readonly label: string }>
                        ).map((tier) => {
                          const active = work.sizingTier === tier.id;
                          return (
                            <button
                              key={tier.id}
                              type="button"
                              aria-pressed={active}
                              disabled={isBusy}
                              className={`wk-sizing-pill${active ? " is-active" : ""}`}
                              data-testid={`work-sizing-tier-${tier.id}`}
                              onClick={async () => {
                                if (!bridge.updateWork || isBusy) return;
                                setBusyAction("sizing");
                                setError(null);
                                try {
                                  const nextTier = active ? null : tier.id;
                                  const res = await bridge.updateWork(nodeId, {
                                    workId: work.id,
                                    sizingTier: nextTier,
                                  });
                                  if (!res.ok) {
                                    setError(res.error ?? "更新体量档位失败");
                                  } else {
                                    setNotice(
                                      nextTier
                                        ? `已设为「${tier.label}」体量档位`
                                        : "已清除体量档位",
                                    );
                                    await loadDetail({ silent: true });
                                    await onUpdated?.();
                                  }
                                } finally {
                                  if (mountedRef.current) setBusyAction(null);
                                }
                              }}
                            >
                              {tier.label}
                            </button>
                          );
                        })}
                      </span>
                    )}
                  </div>
                </section>

                {/* Flat Inline Decision Strip (stage buttons live on top WorkStageBar, so showActions=false avoids double buttons) */}
                <WorkInlineDecisionStrip
                  work={work}
                  card={card}
                  acceptanceChecks={acceptanceChecks}
                  incomingBlockers={incomingBlockers}
                  worksById={worksById}
                  replacementWorkId={replacementWorkId}
                  showActions={false}
                  busy={isBusy}
                  onOverrideBlock={(blockerWorkId) =>
                    void performHomeWorkAction(
                      {
                        workId: work.id,
                        action: "override_block",
                        ...(blockerWorkId ? { blockerWorkId } : {}),
                      },
                      "已忽略误阻塞",
                    )
                  }
                  onSelectWork={onSelectWork}
                  onReawaken={() =>
                    void performHomeWorkAction(
                      { workId: work.id, action: "reawaken" },
                      "已立即唤醒至就绪",
                    )
                  }
                  onOpenInherit={() => void handleInheritToNew()}
                  onResolveConflict={(resolution) => {
                    if (onRequestFriction) {
                      onRequestFriction("resolve_conflict", work, card ?? undefined, {
                        resolution,
                      });
                    }
                  }}
                />

                {/* Priority-Ordered Shared Sections */}
                {sectionOrder.map((secKey) => renderOrderedMainSection(secKey))}
              </div>

              {/* RIGHT GOVERNANCE RAIL: Primary Session & Subagents, Workspace & Leases, Dependencies & DAG, Activity Log */}
              <aside className="wk-home-col-rail" data-testid="work-home-rail">
                {/* Rail Card 1: 主对话与子代理 */}
                <section
                  className="wk-rail-card"
                  data-testid="work-home-sessions-section"
                >
                  <div className="wk-sec-head">
                    <span className="wk-sec-title">
                      <MessageSquareText size={13} aria-hidden="true" />
                      <span>主对话与子代理</span>
                    </span>
                    <span className="wk-sec-hint">唯一主入口</span>
                  </div>

                  {topLevelBoundSessions.length > 0 ? (
                    <div className="wk-rail-session-stack">
                      {topLevelBoundSessions.map((s, idx) => {
                        const cwdMismatched = isBoundSessionCwdMismatched(
                          s.session,
                          linkedCwd,
                          detail?.leases ?? work?.activeLeases,
                          detail?.mount?.id,
                        );
                        return (
                          <div key={s.sessionId} className="wk-rail-session-item">
                            <div className="wk-rail-session-row">
                              <button
                                type="button"
                                className={`bridge-session-link ${
                                  idx === 0
                                    ? "wk-session-primary-btn"
                                    : "wk-session-secondary-btn"
                                }`}
                                onClick={() => openSession(s.sessionId)}
                              >
                                <div className="wk-session-btn-copy">
                                  <strong className="wk-session-btn-title">
                                    <span
                                      className={`bridge-session-dot is-${s.status}`}
                                    />
                                    <span>{s.title}</span>
                                  </strong>
                                  <span className="wk-session-btn-meta">
                                    <span
                                      className={`wk-role-badge${
                                        s.isReadOnly ? " is-readonly" : " is-write"
                                      }`}
                                      data-testid={`work-home-session-role-${s.sessionId}`}
                                    >
                                      {s.roleLabel}
                                    </span>
                                    {s.model ? ` · ${s.model}` : ""}
                                  </span>
                                </div>
                                <span className="wk-session-go">进入 →</span>
                              </button>
                              <button
                                type="button"
                                className="work-icon-btn"
                                disabled={isBusy}
                                onClick={() =>
                                  void handleUnbindSession(s.sessionId)
                                }
                                aria-label="解除对话关联"
                                title="解除对话关联"
                              >
                                <Unlink size={12} />
                              </button>
                            </div>
                            {cwdMismatched && (
                              <div
                                className="wk-session-cwd-mismatch"
                                data-testid={`work-home-session-cwd-mismatch-${s.sessionId}`}
                              >
                                <span
                                  className="wk-session-cwd-mismatch-text"
                                  title={s.session?.cwd}
                                >
                                  {isInternalMetisControlCwd(s.session?.cwd)
                                    ? "该对话启动于绑定前的临时目录"
                                    : `该对话运行于其他目录（${s.session?.cwd}）`}
                                </span>
                                <button
                                  type="button"
                                  className="work-btn work-btn-xs work-btn-secondary wk-session-cwd-relay-btn"
                                  disabled={isBusy}
                                  onClick={() =>
                                    void handleCreateBoundSession(
                                      s.roleId ?? recommendedRoleId,
                                    )
                                  }
                                  data-testid={`work-home-session-relay-new-${s.sessionId}`}
                                >
                                  <MessageSquarePlus
                                    size={11}
                                    aria-hidden="true"
                                  />
                                  <span>在新目录新建接力对话</span>
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="work-muted-hint">
                      暂未关联顶层主对话，新建或关联后即可同步推进。
                    </div>
                  )}

                  <div className="wk-rail-actions-row">
                    <div
                      className="wk-split-btn-group wk-new-session-split"
                      ref={newSessionRoleMenuRef}
                    >
                      <button
                        type="button"
                        className="work-btn work-btn-xs work-btn-primary wk-split-main"
                        disabled={isBusy}
                        onClick={() => void handleCreateBoundSession(recommendedRoleId)}
                        data-testid="work-home-new-session"
                        title={`使用「${recommendedRoleLabel}」在此事项下新建对话（不改变事项阶段）`}
                      >
                        <MessageSquarePlus size={11} aria-hidden="true" />
                        <span>
                          {busyAction === "create_session"
                            ? "创建中…"
                            : `+ 新建对话 · ${recommendedRoleLabel}`}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="work-btn work-btn-xs work-btn-primary wk-split-caret"
                        disabled={isBusy}
                        aria-label="选择新建对话角色"
                        aria-expanded={newSessionRoleMenuOpen}
                        aria-haspopup="menu"
                        onClick={() => setNewSessionRoleMenuOpen((v) => !v)}
                        data-testid="work-home-new-session-role-trigger"
                      >
                        <ChevronDown size={11} aria-hidden="true" />
                      </button>
                      {newSessionRoleMenuOpen && (
                        <div
                          className="wk-split-menu-pop wk-role-picker-pop"
                          role="menu"
                          aria-label="选择新建对话角色"
                          data-testid="work-home-new-session-role-menu"
                        >
                          <div className="wk-role-picker-head">
                            选择角色（不改变事项阶段）
                          </div>
                          {selectableRoles.map((role) => {
                            const roleName = formatWorkRoleLabel(
                              role.id,
                              effectiveRolesCatalog,
                            );
                            const ro = isReadOnlyRoleSpec(
                              role.id,
                              effectiveRolesCatalog,
                            );
                            const isRec = role.id === recommendedRoleId;
                            return (
                              <button
                                key={role.id}
                                type="button"
                                role="menuitem"
                                className={`wk-split-menu-item wk-role-picker-item${
                                  isRec ? " is-recommended" : ""
                                }`}
                                onClick={() =>
                                  void handleCreateBoundSession(role.id)
                                }
                                data-testid={`work-home-new-session-role-${role.id}`}
                              >
                                <span className="wk-role-picker-item-top">
                                  <strong>{roleName}</strong>
                                  <span className="wk-role-picker-badges">
                                    <span
                                      className={`wk-role-badge${
                                        ro ? " is-readonly" : " is-write"
                                      }`}
                                    >
                                      {ro ? "只读" : "读写"}
                                    </span>
                                    {isRec && (
                                      <span className="wk-tag tone-accent">
                                        推荐
                                      </span>
                                    )}
                                  </span>
                                </span>
                                {role.description && (
                                  <span className="wk-role-picker-desc">
                                    {role.description}
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                    {unboundHostSessions.length > 0 && (
                      <button
                        type="button"
                        className="work-btn work-btn-xs work-btn-secondary"
                        onClick={() => setBindPickerOpen((v) => !v)}
                      >
                        <Link2 size={11} aria-hidden="true" />
                        <span>关联已有</span>
                      </button>
                    )}
                  </div>

                  {bindPickerOpen && unboundHostSessions.length > 0 && (
                    <div className="bridge-bind-picker">
                      {unboundHostSessions.slice(0, 6).map((s) => (
                        <button
                          key={s.id}
                          type="button"
                          className="bridge-bind-option"
                          onClick={() => void handleBindSession(s.id)}
                        >
                          <span className="bridge-bind-option-title">
                            {s.title}
                          </span>
                          <span className="work-muted-hint mono">{s.project}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  {allSubagents.length > 0 && (
                    <div className="wk-rail-subagents">
                      <button
                        type="button"
                        className="wk-rail-subagents-toggle"
                        aria-expanded={subagentsExpanded}
                        onClick={() => setSubagentsExpanded((v) => !v)}
                        data-testid="work-home-subagents-toggle"
                      >
                        <span>
                          {subagentsExpanded ? "▾" : "▸"} ↳ 附属子代理 (
                          {allSubagents.length})
                        </span>
                      </button>
                      {subagentsExpanded && (
                        <div className="wk-rail-subagents-list">
                          {allSubagents.map((sub) => (
                            <button
                              key={sub.id}
                              type="button"
                              className="wk-rail-subagent-item"
                              onClick={() =>
                                (onOpenSubagent ?? onSelectSession)?.(
                                  sub.id,
                                  nodeId,
                                )
                              }
                            >
                              <span className="wk-rail-subagent-name">
                                ↳ {sub.label}
                              </span>
                              <span
                                className={`bridge-session-dot is-${sub.status}`}
                                title={sub.status}
                              />
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </section>

                {/* Rail Card 2: 工作目录与执行租约 (Native capability, no pack gate) */}
                <section
                  className="wk-rail-card"
                  data-testid="work-home-leases-section"
                >
                  <div className="wk-sec-head">
                    <span className="wk-sec-title">
                      <FolderGit2 size={13} aria-hidden="true" />
                      <span>工作目录与执行环境</span>
                    </span>
                    {detail?.mount && (
                      <span className="wk-tag mono">
                        {detail.mount.driver === "git" ? "Git" : "目录"}
                      </span>
                    )}
                  </div>

                  {/* First-class Git Worktree Environment Card */}
                  {worktreeCtx && (
                    <div
                      className="wk-worktree-env-card"
                      data-testid="work-home-worktree-card"
                    >
                      <div className="wk-worktree-env-head">
                        <span
                          className="wk-worktree-env-branch mono"
                          title={worktreeCtx.worktreePath}
                        >
                          <GitFork size={12} aria-hidden="true" />
                          <span className="is-truncate">
                            {worktreeCtx.branchName}
                          </span>
                        </span>
                        <span
                          className={`work-micro-tag ${
                            typeof worktreeCtx.dirtyCount === "number" &&
                            worktreeCtx.dirtyCount > 0
                              ? "tone-degraded"
                              : "tone-ok"
                          }`}
                        >
                          {typeof worktreeCtx.dirtyCount === "number"
                            ? worktreeCtx.dirtyCount > 0
                              ? `${worktreeCtx.dirtyCount} 处未提交改动`
                              : "工作树干净"
                            : "隔离分支"}
                        </span>
                      </div>
                      <div className="wk-worktree-env-actions">
                        {primaryTopLevelSession && (
                          <button
                            type="button"
                            className="work-btn work-btn-xs work-btn-secondary"
                            onClick={() =>
                              openSession(primaryTopLevelSession.id)
                            }
                            data-testid="work-home-wt-open-session"
                          >
                            <ArrowUpRight size={11} aria-hidden="true" />
                            <span>进入执行对话</span>
                          </button>
                        )}
                        {onOpenWorkInspector && (
                          <button
                            type="button"
                            className="work-btn work-btn-xs work-btn-secondary"
                            onClick={() =>
                              onOpenWorkInspector({
                                hostId: nodeId,
                                cwd: worktreeCtx.worktreePath,
                                project: work.projectKey ?? undefined,
                                tab: "diff",
                              })
                            }
                            data-testid="work-home-wt-open-diff"
                          >
                            <FileDiff size={11} aria-hidden="true" />
                            <span>查看文件与 Diff</span>
                          </button>
                        )}
                        {isWorkTerminal(work.status) &&
                          typeof bridge.removeWorkspaceWorktree === "function" && (
                            <button
                              type="button"
                              className="work-btn work-btn-xs work-btn-danger-soft"
                              onClick={() => setWorktreeRemoveOpen(true)}
                              data-testid="work-home-wt-recycle-btn"
                            >
                              <Trash2 size={11} aria-hidden="true" />
                              <span>回收隔离 Worktree</span>
                            </button>
                          )}
                      </div>
                    </div>
                  )}

                  {linkedCwd ? (
                    <div className="wk-rail-cwd-row">
                      <span className="wk-rail-cwd mono" title={linkedCwd}>
                        {linkedCwd}
                      </span>
                      <button
                        type="button"
                        className="work-btn work-btn-xs work-btn-ghost"
                        disabled={isBusy}
                        onClick={() => void handleUnmountDir()}
                        data-testid="work-home-unmount-btn"
                      >
                        <FolderMinus size={11} aria-hidden="true" />
                        <span>取消关联</span>
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="work-btn work-btn-xs work-btn-secondary"
                      disabled={isBusy}
                      onClick={() => setMountPickerOpen((v) => !v)}
                      data-testid="work-home-mount-trigger"
                    >
                      <Plus size={11} aria-hidden="true" />
                      <span>关联工作目录</span>
                    </button>
                  )}

                  {mountPickerOpen && (
                    <div
                      className="bridge-mount-picker"
                      data-testid="work-home-mount-picker"
                    >
                      {hostWorkspaces.length > 0 && (
                        <div className="bridge-mount-presets">
                          {hostWorkspaces.map((ws) => (
                            <button
                              key={ws.id}
                              type="button"
                              className="work-btn work-btn-xs work-btn-secondary"
                              onClick={() =>
                                void handleMountDir(
                                  ws.cwd,
                                  ws.isGitRepo ? "git" : "folder",
                                )
                              }
                            >
                              <FolderGit2 size={11} aria-hidden="true" />
                              <span>{ws.project}</span>
                            </button>
                          ))}
                        </div>
                      )}
                      <div className="bridge-mount-custom-row">
                        <input
                          type="text"
                          className="work-text-input mono"
                          placeholder="输入目录路径，如 ~/project/metis"
                          value={mountPathInput}
                          onChange={(e) => setMountPathInput(e.target.value)}
                        />
                        <button
                          type="button"
                          className="work-btn work-btn-xs work-btn-primary"
                          disabled={!mountPathInput.trim() || isBusy}
                          onClick={() => void handleMountDir(mountPathInput)}
                        >
                          确定
                        </button>
                      </div>
                    </div>
                  )}

                  {(detail?.leases?.length ?? 0) > 0 && (
                    <div className="wk-rail-leases">
                      {detail!.leases!.map((lease) => (
                        <div
                          key={lease.id}
                          className={`wk-lease-row is-${lease.status}`}
                          data-testid={`work-home-lease-${lease.id}`}
                        >
                          <div className="wk-lease-row-top">
                            <span className="wk-lease-kind">
                              {WORK_ISOLATION_LABEL[lease.isolationKind]} ·{" "}
                              {lease.access === "read_only" ? "只读" : "读写"}
                            </span>
                            <span className="wk-tag">
                              {LEASE_STATUS_LABEL[lease.status] ?? lease.status}
                            </span>
                          </div>
                          <span
                            className="wk-lease-path mono"
                            title={lease.checkoutPath}
                          >
                            {lease.checkoutPath}
                          </span>
                        </div>
                      ))}
                    </div>
                  )}
                </section>

                {/* Rail Card 3: 前后依赖与邻域图谱 */}
                {(hasNeighborhoodEdges ||
                  relations.upstream.length > 0 ||
                  relations.downstream.length > 0 ||
                  relations.conflicts.length > 0 ||
                  Boolean(bridge.mutateWorkEdge)) && (
                  <section
                    className="wk-rail-card"
                    data-testid="work-home-deps-section"
                  >
                    <div className="wk-sec-head">
                      <span className="wk-sec-title">
                        <GitBranch size={13} aria-hidden="true" />
                        <span>前后依赖与邻域图谱</span>
                      </span>
                      {bridge.mutateWorkEdge && allWorks.length > 1 && (
                        <button
                          type="button"
                          className="work-btn work-btn-xs work-btn-secondary"
                          onClick={() => setEdgeFormOpen((v) => !v)}
                          data-testid="work-home-edge-add-trigger"
                        >
                          <Plus size={11} aria-hidden="true" />
                          <span>管理</span>
                        </button>
                      )}
                    </div>

                    {edgeFormOpen && bridge.mutateWorkEdge && (
                      <div
                        className="work-inline-panel stacked"
                        data-testid="work-home-edge-form"
                      >
                        <div className="work-inline-row">
                          <MetisSelect
                            size="xs"
                            className="work-select-mini"
                            ariaLabel="关系方向"
                            value={edgeDirection}
                            options={edgeDirectionOptions}
                            onChange={(next) =>
                              setEdgeDirection(
                                next as "upstream" | "downstream",
                              )
                            }
                          />
                          <MetisSelect
                            size="xs"
                            className="work-select-mini"
                            ariaLabel="关系类型"
                            value={edgeKind}
                            options={edgeKindOptions}
                            onChange={(next) =>
                              setEdgeKind(next as WorkEdgeKind)
                            }
                          />
                        </div>
                        <MetisSelect
                          size="sm"
                          className="work-select-input"
                          ariaLabel="目标事项"
                          value={edgeTargetId}
                          options={edgeTargetOptions}
                          onChange={(next) => setEdgeTargetId(next)}
                        />
                        <div className="work-inline-row">
                          <input
                            type="text"
                            className="work-text-input"
                            placeholder="原因（可选）"
                            value={edgeReason}
                            onChange={(e) => setEdgeReason(e.target.value)}
                          />
                          <button
                            type="button"
                            className="work-btn work-btn-xs work-btn-primary"
                            disabled={!edgeTargetId || isBusy}
                            onClick={() => void handleAddEdge()}
                            data-testid="work-home-edge-submit"
                          >
                            添加
                          </button>
                        </div>
                      </div>
                    )}

                    {hasNeighborhoodEdges && (
                      <div className="bridge-home-neighborhood-dag-wrap">
                        <WorkInteractiveDag
                          works={neighborhoodWorks}
                          edges={mergedEdges}
                          mode="neighborhood"
                          centerWorkId={workId}
                          direction="LR"
                          onSelectWork={(targetId) => {
                            if (targetId !== workId) onSelectWork(targetId);
                          }}
                          testId="work-home-neighborhood-dag"
                        />
                      </div>
                    )}

                    {relations.upstream.length > 0 && (
                      <div className="wk-rail-dep-group">
                        <div className="bridge-deps-label">前置依赖</div>
                        {relations.upstream.map((u) => {
                          const depLabel = u.status
                            ? formatWorkAccessibleLabel(u.title, u.status)
                            : u.hasTitle
                              ? u.title
                              : u.id;
                          const srcLabel = formatWorkEdgeSourceLabel(u.source);
                          return (
                            <div key={u.id} className="bridge-dep-card-wrap">
                              <button
                                type="button"
                                className="bridge-dep-card"
                                onClick={() => onSelectWork(u.id)}
                                title={depLabel}
                                aria-label={depLabel}
                              >
                                {u.status && (
                                  <WorkStatusMark
                                    status={u.status}
                                    size={11}
                                    pulse={false}
                                    decorative
                                  />
                                )}
                                <span className="bridge-dep-title">
                                  {u.title}
                                </span>
                                {srcLabel && (
                                  <span className="work-micro-tag tone-muted">
                                    {srcLabel}
                                  </span>
                                )}
                                <ArrowRight size={11} aria-hidden="true" />
                              </button>
                              {bridge.mutateWorkEdge && (
                                <button
                                  type="button"
                                  className="work-icon-btn"
                                  disabled={isBusy}
                                  onClick={() =>
                                    void handleRemoveEdge(u.id, work.id, "blocks")
                                  }
                                  aria-label={`移除前置依赖 ${u.title}`}
                                >
                                  <X size={11} />
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {relations.downstream.length > 0 && (
                      <div className="wk-rail-dep-group">
                        <div className="bridge-deps-label">下游受影响</div>
                        {relations.downstream.map((d) => {
                          const depLabel = d.status
                            ? formatWorkAccessibleLabel(d.title, d.status)
                            : d.hasTitle
                              ? d.title
                              : d.id;
                          const srcLabel = formatWorkEdgeSourceLabel(d.source);
                          return (
                            <div key={d.id} className="bridge-dep-card-wrap">
                              <button
                                type="button"
                                className="bridge-dep-card"
                                onClick={() => onSelectWork(d.id)}
                                title={depLabel}
                                aria-label={depLabel}
                              >
                                {d.status && (
                                  <WorkStatusMark
                                    status={d.status}
                                    size={11}
                                    pulse={false}
                                    decorative
                                  />
                                )}
                                <span className="bridge-dep-title">
                                  {d.title}
                                </span>
                                {srcLabel && (
                                  <span className="work-micro-tag tone-muted">
                                    {srcLabel}
                                  </span>
                                )}
                                <ArrowRight size={11} aria-hidden="true" />
                              </button>
                              {bridge.mutateWorkEdge && (
                                <button
                                  type="button"
                                  className="work-icon-btn"
                                  disabled={isBusy}
                                  onClick={() =>
                                    void handleRemoveEdge(work.id, d.id, "blocks")
                                  }
                                  aria-label={`移除下游依赖 ${d.title}`}
                                >
                                  <X size={11} />
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {relations.conflicts.length > 0 && (
                      <div className="wk-rail-dep-group">
                        <div className="bridge-deps-label">替代 / 分歧</div>
                        {relations.conflicts.map((c) => (
                          <div
                            key={`${c.kind}:${c.id}`}
                            className="bridge-dep-card-wrap"
                          >
                            <button
                              type="button"
                              className="bridge-dep-card is-conflict"
                              onClick={() => onSelectWork(c.id)}
                              title={c.hasTitle ? c.title : c.id}
                            >
                              <span className="bridge-dep-tag">
                                {c.kind === "contradicts" ? "分歧" : "替代"}
                              </span>
                              <span className="bridge-dep-title">{c.title}</span>
                              <ArrowRight size={11} aria-hidden="true" />
                            </button>
                            {bridge.mutateWorkEdge && (
                              <button
                                type="button"
                                className="work-icon-btn"
                                disabled={isBusy}
                                onClick={() =>
                                  void handleRemoveEdge(c.fromId, c.toId, c.kind)
                                }
                                aria-label={`移除关系 ${c.title}`}
                              >
                                <X size={11} />
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                )}

                {/* Rail Card 4: 流转记录 (Runs + Events + Heritage) */}
                <section
                  className="wk-rail-card"
                  data-testid="work-home-runs-section"
                >
                  <div className="wk-sec-head">
                    <span className="wk-sec-title">
                      <History size={13} aria-hidden="true" />
                      <span>流转记录</span>
                      <span className="wk-tag tnum">
                        {(detail?.runs.length ?? 0) + (detail?.events.length ?? 0)}
                      </span>
                    </span>
                    {(work.status === "composted" ||
                      work.status === "superseded") && (
                      <button
                        type="button"
                        className="work-btn work-btn-xs work-btn-accent"
                        disabled={isBusy}
                        onClick={() => void handleInheritToNew()}
                        data-testid="work-home-inherit-btn"
                      >
                        <Sprout size={11} aria-hidden="true" />
                        <span>复用经验</span>
                      </button>
                    )}
                  </div>

                  {detail && detail.runs.length > 0 && (
                    <div className="wk-rail-runs-list">
                      {detail.runs.map((run) => (
                        <div
                          key={run.id}
                          className={`wk-rail-run-row status-${run.status}`}
                          data-testid={`work-home-run-${run.id}`}
                        >
                          <div className="wk-rail-run-top">
                            <span className="wk-rail-run-kind">
                              <Bot size={11} aria-hidden="true" />
                              <span>{RUN_KIND_LABEL[run.kind] ?? run.kind}</span>
                            </span>
                            <span className="wk-sec-hint mono tnum">
                              {formatWorkRunStatusLabel(run.status)} ·{" "}
                              {formatBridgeRelativeTime(run.startedAt)}
                            </span>
                          </div>
                          <div className="wk-rail-run-summary">
                            {run.summary ||
                              formatWorkExecutorLabel(
                                run.executorId,
                                effectiveRolesCatalog,
                              )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {detail && detail.events.length > 0 ? (
                    <div className="wk-rail-events">
                      {[...detail.events]
                        .reverse()
                        .slice(0, historyExpanded ? undefined : 5)
                        .map((evt) => (
                          <div key={evt.id} className="wk-rail-event-row">
                            <span className="wk-rail-event-time mono tnum">
                              {formatBridgeRelativeTime(evt.ts)}
                            </span>
                            <span className="wk-rail-event-text">
                              {formatWorkEventHuman(evt)}
                            </span>
                          </div>
                        ))}
                      {detail.events.length > 5 && (
                        <button
                          type="button"
                          className="work-link-btn"
                          onClick={() => setHistoryExpanded((v) => !v)}
                        >
                          {historyExpanded
                            ? "收起早期记录"
                            : `查看全部 ${detail.events.length} 条记录`}
                        </button>
                      )}
                    </div>
                  ) : (
                    !detail?.runs.length && (
                      <div className="work-muted-hint">暂无流转记录</div>
                    )
                  )}

                  {detail && detail.heritagePreview.items.length > 0 && (
                    <div className="wk-rail-heritage">
                      <div className="bridge-deps-label">可复用历史经验</div>
                      {detail.heritagePreview.items.map((refItem) => (
                        <div
                          key={refItem.sourceArtifactId}
                          className="bridge-ref-row"
                        >
                          <div className="bridge-ref-title">{refItem.title}</div>
                          <div className="bridge-ref-summary">
                            {refItem.l1Summary}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </section>
              </aside>
            </div>
          )}
        </div>
      </div>

      {/* Unified 2-way Send-Back Modal */}
      {work && (
        <WorkSendBackModal
          open={sendBackModal.open}
          workTitle={work.title}
          initialMode={sendBackModal.mode}
          criterion={sendBackModal.criterion}
          busy={isBusy}
          onClose={() =>
            setSendBackModal({ open: false, mode: "active", criterion: null })
          }
          onSubmit={handleSendBackSubmit}
        />
      )}

      {worktreeRemoveOpen &&
        worktreeCtx &&
        typeof bridge.removeWorkspaceWorktree === "function" && (
        <WorktreeRemoveConfirmModal
          hostId={nodeId}
          hostName={worktreeHostName}
          worktreePath={worktreeCtx.worktreePath}
          repoRoot={worktreeCtx.repoRoot}
          branch={worktreeCtx.branchName}
          isManaged={worktreeCtx.isManaged}
          pathExists={worktreeCtx.pathExists}
          dirtyCount={worktreeCtx.dirtyCount}
          activeIdleSessionCount={worktreeIdleSessionsCount}
          activeBusySessionCount={worktreeBusySessions.length}
          onProbeStatus={
            typeof bridge.refreshWorkspaceGit === "function"
              ? () => {
                  void bridge.refreshWorkspaceGit(
                    nodeId,
                    worktreeCtx.worktreePath,
                  );
                }
              : undefined
          }
          onJumpToBusySession={
            worktreeBusySessions[0]
              ? () => {
                  setWorktreeRemoveOpen(false);
                  openSession(worktreeBusySessions[0]!.id);
                }
              : undefined
          }
          onConfirm={async (opts) => {
            const res = await bridge.removeWorkspaceWorktree(
              nodeId,
              worktreeCtx.worktreePath,
              opts,
            );
            if (res.ok) {
              setWorktreeRemoveOpen(false);
              setNotice(`已回收隔离 Worktree (${worktreeCtx.branchName})`);
              await loadDetail({ silent: true });
              await onUpdated?.();
            }
            return res;
          }}
          onClose={() => setWorktreeRemoveOpen(false)}
        />
      )}
    </div>
  );
}
