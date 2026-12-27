import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  ArrowLeft,
  ArrowRight,
  Bot,
  CalendarCheck,
  Check,
  ChevronDown,
  ChevronRight,
  Edit3,
  FileDiff,
  FileText,
  FolderGit2,
  FolderMinus,
  GitBranch,
  History,
  Link2,
  Lock,
  MessageSquarePlus,
  MessageSquareText,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Sprout,
  Unlink,
  Unlock,
  X,
} from "lucide-react";
import type { WorkRunKind } from "@metis/protocol/work";
import { useMetisBridge } from "../bridge/context";
import { createMarkdownImageResolver } from "../bridge/markdown-image-resolver";
import { buildSafeImageDataUrl } from "../bridge/media-attachments";
import {
  dirnamePosixOrHost,
  type OpenFileReferenceOptions,
  type ParsedFileReference,
} from "../bridge/path-utils";
import type {
  CapabilityPackDto,
  SessionItem,
  WorkArtifactId,
  WorkArtifactReadResponse,
  WorkBridgeNodeDto,
  WorkBridgeResponse,
  WorkDecayingReviewRating,
  WorkDetailResponse,
  WorkEdgeDto,
  WorkEdgeKind,
  WorkGlassBoxCardDto,
  WorkId,
  WorkLifeCheckInOutcome,
  WorkRecordDto,
  WorkStatus,
  WorkspaceEntry,
} from "../bridge/types";
import { MarkdownBody } from "./MarkdownBody";
import { WorkInteractiveDag } from "./WorkInteractiveDag";
import { WorkStatusMark } from "./WorkStatusMark";
import {
  BRIDGE_EDITABLE_STATUSES,
  extractWorkWorkspaces,
  formatBridgeRelativeTime,
  formatWorkEventHuman,
  isCapabilityPackInstalled,
  isWorkSpecLocked,
} from "./bridge-view-utils";
import {
  MEDIA_ARTIFACT_PREVIEW_MAX_BYTES,
  WORK_ARTIFACT_KIND_LABEL,
  WORK_ISOLATION_LABEL,
  WORK_MAINLINE_STAGES,
  WORK_STAGE_SHORT_LABEL,
  WORK_STATUS_LABEL,
  formatWorkAccessibleLabel,
  formatWorkEdgeSourceLabel,
  formatWorkExecutorLabel,
  formatWorkRoleLabel,
  formatWorkRunStatusLabel,
  isWorkTerminal,
  type WorkMainlineStage,
} from "./work-view-utils";
import { resolveArtifactMainlineStage } from "./WorkGlassCard";

export interface WorkItemHomeViewProps {
  readonly nodeId: string;
  readonly workId: WorkId;
  readonly bridgeData: WorkBridgeResponse | null;
  readonly allWorks: readonly WorkRecordDto[];
  readonly graphEdges?: readonly WorkEdgeDto[];
  readonly sessions: readonly SessionItem[];
  readonly hostWorkspaces: readonly WorkspaceEntry[];
  readonly installedPacks: readonly CapabilityPackDto[];
  readonly onBack: () => void;
  readonly onFocusProjectInGraph?: (projectKey: string) => void;
  readonly onSelectWork: (workId: WorkId) => void;
  readonly onSelectSession?: (sessionId: string, hostId?: string) => void;
  readonly onOpenSubagent?: (subagentId: string, hostId?: string) => void;
  readonly onCreateWorkSession?: (
    work: WorkRecordDto,
    cwd?: string | null,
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
    action: "compost" | "supersede" | "resolve_conflict",
    work: WorkRecordDto,
    card?: WorkGlassBoxCardDto,
  ) => void;
  readonly onAskMetis?: (work: WorkRecordDto) => void;
  readonly onUpdated?: () => Promise<void> | void;
  readonly refreshSeq?: number;
}

const REVIEW_RATING_BUTTONS: ReadonlyArray<{
  readonly rating: WorkDecayingReviewRating;
  readonly label: string;
}> = [
  { rating: "again", label: "忘了" },
  { rating: "hard", label: "有点难" },
  { rating: "good", label: "记住了" },
  { rating: "easy", label: "很熟" },
];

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

export function WorkItemHomeView({
  nodeId,
  workId,
  bridgeData,
  allWorks,
  graphEdges,
  sessions,
  hostWorkspaces,
  installedPacks,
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
}: WorkItemHomeViewProps) {
  const { bridge } = useMetisBridge();

  const [detail, setDetail] = useState<WorkDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Living spec inline editing
  const [editingSpec, setEditingSpec] = useState(false);
  const [draftSpec, setDraftSpec] = useState("");

  // Delayed mount inline picker
  const [mountPickerOpen, setMountPickerOpen] = useState(false);
  const [mountPathInput, setMountPathInput] = useState("");

  // Add child sub-item inline input
  const [newChildTitle, setNewChildTitle] = useState("");
  const [addingChild, setAddingChild] = useState(false);

  // Bind existing session picker
  const [bindPickerOpen, setBindPickerOpen] = useState(false);

  // Low-frequency edge editor
  const [edgeFormOpen, setEdgeFormOpen] = useState(false);
  const [edgeTargetId, setEdgeTargetId] = useState<string>("");
  const [edgeKind, setEdgeKind] = useState<WorkEdgeKind>("blocks");
  const [edgeDirection, setEdgeDirection] = useState<"upstream" | "downstream">(
    "upstream",
  );
  const [edgeReason, setEdgeReason] = useState("");

  // Expanded output document preview
  const [expandedArtId, setExpandedArtId] = useState<WorkArtifactId | null>(null);
  const [artContentMap, setArtContentMap] = useState<
    Record<string, WorkArtifactReadResponse>
  >({});
  const [artLoadingId, setArtLoadingId] = useState<WorkArtifactId | null>(null);

  // Collapsible history
  const [historyOpen, setHistoryOpen] = useState(false);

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
    setEditingSpec(false);
    setDraftSpec("");
    setMountPickerOpen(false);
    setBindPickerOpen(false);
    setNewChildTitle("");
    setExpandedArtId(null);
    setNotice(null);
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

  const worksById = useMemo(() => {
    const map = new Map<WorkId, WorkRecordDto>();
    for (const w of allWorks) map.set(w.id, w);
    if (work) map.set(work.id, work);
    return map;
  }, [allWorks, work]);

  const workspaces = useMemo(() => {
    const list: string[] = [];
    for (const ws of bridgeNode?.workspaces ?? []) {
      if (ws.trim() && !list.includes(ws.trim())) list.push(ws.trim());
    }
    if (work) {
      for (const ws of extractWorkWorkspaces(work)) {
        if (!list.includes(ws)) list.push(ws);
      }
    }
    return list;
  }, [bridgeNode?.workspaces, work]);

  const effectiveWorkCwd = useMemo(() => {
    const direct = detail?.linkedCwd?.trim() || detail?.mount?.rootPath?.trim();
    if (direct) return direct;
    const leasePath = (detail?.leases ?? work?.activeLeases ?? []).find(
      (l) => l.status === "active" && l.checkoutPath?.trim(),
    )?.checkoutPath?.trim();
    if (leasePath) return leasePath;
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
        return candidate;
      }
      const matched = hostWorkspaces.find(
        (ws) =>
          ws.project.toLowerCase() === candidate.toLowerCase() ||
          ws.cwd === candidate,
      );
      if (matched?.cwd?.trim()) return matched.cwd.trim();
    }
    const boundIds = new Set<string>();
    for (const s of bridgeNode?.boundSessions ?? []) boundIds.add(s.sessionId);
    if (bridgeData?.sessionBindings) {
      for (const [sid, wid] of Object.entries(bridgeData.sessionBindings)) {
        if (wid === workId) boundIds.add(sid);
      }
    }
    for (const s of sessions) {
      if (
        !s.archived &&
        s.hostId === nodeId &&
        (boundIds.has(s.id) || s.pendingWorkId === workId) &&
        s.cwd?.trim()
      ) {
        return s.cwd.trim();
      }
    }
    return undefined;
  }, [
    bridgeData?.sessionBindings,
    bridgeNode?.boundSessions,
    detail?.leases,
    detail?.linkedCwd,
    detail?.mount?.rootPath,
    hostWorkspaces,
    nodeId,
    sessions,
    work?.activeLeases,
    work?.projectKey,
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
      const matchedWs = hostWorkspaces.find(
        (ws) => ws.cwd === effectiveWorkCwd,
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

  const expandedArtifactBaseDir = useMemo(() => {
    if (!expandedArtId || !detail) return null;
    const art = detail.artifacts.find((a) => a.id === expandedArtId);
    if (!art?.l2Detail) return null;
    const candidates = [
      art.l2Detail.filePath,
      art.l2Detail.path,
      art.l2Detail.relativePath,
      art.l2Detail.sourcePath,
    ];
    for (const candidate of candidates) {
      if (typeof candidate === "string" && candidate.trim()) {
        return dirnamePosixOrHost(candidate.trim()) || null;
      }
    }
    return null;
  }, [expandedArtId, detail]);

  const handleOpenExpandedArtifactFile = useMemo(() => {
    if (!onOpenFile) return undefined;
    return (target: ParsedFileReference) => {
      onOpenFile(target, {
        ...(effectiveWorkCwd ? { baseCwd: effectiveWorkCwd } : {}),
        ...(expandedArtifactBaseDir
          ? { baseDir: expandedArtifactBaseDir }
          : {}),
      });
    };
  }, [onOpenFile, effectiveWorkCwd, expandedArtifactBaseDir]);

  const expandedArtifactImageResolver = useMemo(
    () =>
      createMarkdownImageResolver({
        bridge,
        nodeId,
        workspaceCwd: effectiveWorkCwd,
        baseDir: expandedArtifactBaseDir,
      }),
    [bridge, nodeId, effectiveWorkCwd, expandedArtifactBaseDir],
  );

  const codeWorkspaceEnabled = isCapabilityPackInstalled(
    installedPacks,
    "code_workspace",
  );
  const spacedReviewEnabled = isCapabilityPackInstalled(
    installedPacks,
    "spaced_review",
  );
  const recurringHabitsEnabled = isCapabilityPackInstalled(
    installedPacks,
    "recurring_habits",
  );

  // Merge bound sessions from bridge bindings + live snapshot sessions
  const boundSessions = useMemo(() => {
    const boundIds = new Set<string>();
    for (const s of bridgeNode?.boundSessions ?? []) {
      boundIds.add(s.sessionId);
    }
    if (bridgeData?.sessionBindings) {
      for (const [sid, wid] of Object.entries(bridgeData.sessionBindings)) {
        if (wid === workId) boundIds.add(sid);
      }
    }

    const sessionById = new Map<string, SessionItem>();
    const subagentsByParent = new Map<string, SessionItem[]>();
    for (const s of sessions) {
      if (s.archived) continue;
      sessionById.set(s.id, s);
      if (s.origin === "subagent" && s.parentSessionId) {
        const list = subagentsByParent.get(s.parentSessionId) ?? [];
        list.push(s);
        subagentsByParent.set(s.parentSessionId, list);
      }
    }

    const out: Array<{
      readonly sessionId: string;
      readonly title: string;
      readonly status: string;
      readonly model?: string;
      readonly updatedLabel?: string;
      readonly subagents: ReadonlyArray<{
        readonly id: string;
        readonly label: string;
        readonly status: string;
      }>;
    }> = [];

    for (const sid of boundIds) {
      const live = sessionById.get(sid);
      if (
        live?.origin === "subagent" &&
        live.parentSessionId &&
        boundIds.has(live.parentSessionId)
      ) {
        continue;
      }
      const summary = bridgeNode?.boundSessions.find((b) => b.sessionId === sid);
      const subMap = new Map<
        string,
        { readonly id: string; readonly label: string; readonly status: string }
      >();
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
      out.push({
        sessionId: sid,
        title: live?.title ?? summary?.title ?? "关联对话",
        status: live?.status ?? summary?.state ?? "idle",
        model: live?.model ?? summary?.model,
        updatedLabel: live?.updatedLabel,
        subagents: [...subMap.values()],
      });
    }
    return out;
  }, [bridgeData?.sessionBindings, bridgeNode, sessions, workId]);

  const unboundHostSessions = useMemo(() => {
    const boundSet = new Set(boundSessions.map((s) => s.sessionId));
    return sessions.filter(
      (s) =>
        !s.archived &&
        !s.isDraft &&
        s.origin !== "subagent" &&
        s.origin !== "sidecar" &&
        s.hostId === nodeId &&
        !boundSet.has(s.id),
    );
  }, [boundSessions, nodeId, sessions]);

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

  const neighborhoodWorks = useMemo(() => {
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
        projectKey: record.projectKey,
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
  }, [mergedEdges, work?.projectKey, worksById]);

  const hasNeighborhoodEdges = useMemo(
    () => mergedEdges.some((e) => e.fromId === workId || e.toId === workId),
    [mergedEdges, workId],
  );

  const relations = useMemo(() => {
    const edges = mergedEdges;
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

    for (const e of edges) {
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

  const handleStatusChange = async (nextStatus: WorkStatus) => {
    if (!work || !bridge.updateWork || busyAction) return;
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
      await loadDetail();
      await onUpdated?.();
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const handleSaveSpec = async () => {
    if (!work || !bridge.updateWork || busyAction) return;
    const targetNodeId = nodeIdRef.current;
    setBusyAction("spec");
    setError(null);
    try {
      const res = await bridge.updateWork(targetNodeId, {
        workId: work.id,
        livingSpec: draftSpec,
        lockSpec: true,
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok) {
        setError(res.error ?? "保存事项说明失败");
        return;
      }
      setEditingSpec(false);
      setNotice("已保存并锁定你的修改，助手不会自动覆盖");
      await loadDetail();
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
      setNotice("已解除锁定，助手可以继续协助更新说明");
      await loadDetail();
      await onUpdated?.();
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const handleToggleAcceptance = async (itemText: string) => {
    if (!work || !bridge.updateWork || busyAction) return;
    const targetNodeId = nodeIdRef.current;
    const prevMap =
      work.traits.acceptanceDone && typeof work.traits.acceptanceDone === "object"
        ? (work.traits.acceptanceDone as Record<string, boolean>)
        : {};
    const nextMap = { ...prevMap, [itemText]: !prevMap[itemText] };
    setBusyAction(`acc:${itemText}`);
    try {
      const res = await bridge.updateWork(targetNodeId, {
        workId: work.id,
        traits: { ...work.traits, acceptanceDone: nextMap },
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok) {
        setError(res.error ?? "更新检查项失败");
        return;
      }
      await loadDetail();
      await onUpdated?.();
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const handleAddChildWork = async () => {
    const title = newChildTitle.trim();
    if (!work || !title || !bridge.createWork || addingChild) return;
    const targetNodeId = nodeIdRef.current;
    setAddingChild(true);
    setError(null);
    try {
      const res = await bridge.createWork(targetNodeId, {
        title,
        parentId: work.id,
        projectKey: work.projectKey,
        skipDedup: true,
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok) {
        setError(res.error ?? "添加子项失败");
        return;
      }
      setNewChildTitle("");
      await loadDetail();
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
    const matchedWs = hostWorkspaces.find((ws) => ws.cwd === clean);
    const detectedDriver: "git" | "folder" =
      explicitDriver ?? (matchedWs?.isGitRepo ? "git" : "folder");
    setBusyAction("mount");
    setError(null);
    try {
      const res = await bridge.mountWorkWorkspace(targetNodeId, {
        workId: work.id,
        op: "mount",
        driver: detectedDriver,
        rootPath: clean,
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok) {
        setError(res.error ?? "关联目录失败");
        return;
      }
      setMountPickerOpen(false);
      setMountPathInput("");
      setNotice(`已关联目录：${clean}`);
      await loadDetail();
      await onUpdated?.();
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const handleDispatchWork = async () => {
    if (!work || !bridge.dispatchWork || busyAction) return;
    const targetNodeId = nodeIdRef.current;
    const targetCwd = effectiveWorkCwd || "";
    if (!targetCwd) {
      setError("请先关联一个工作目录后再派发后台执行");
      setMountPickerOpen(true);
      return;
    }
    setBusyAction("dispatch");
    setError(null);
    try {
      const res = await bridge.dispatchWork(targetNodeId, {
        workId: work.id,
        title: work.title,
        prompt: work.livingSpec?.trim() || work.summary?.trim() || work.title,
        projectKey: work.projectKey,
        cwd: targetCwd,
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok) {
        setError(res.error ?? "派发执行失败");
        return;
      }
      setNotice("已派发后台执行会话");
      await loadDetail();
      await onUpdated?.();
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const handleToggleChildStatus = async (child: WorkRecordDto) => {
    if (!bridge.updateWork || busyAction) return;
    const targetNodeId = nodeIdRef.current;
    const nextStatus: WorkStatus = child.status === "done" ? "ready" : "done";
    setBusyAction(`child:${child.id}`);
    setError(null);
    try {
      const res = await bridge.updateWork(targetNodeId, {
        workId: child.id,
        status: nextStatus,
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok) {
        setError(res.error ?? "更新子项状态失败");
        return;
      }
      await loadDetail();
      await onUpdated?.();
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
      await loadDetail();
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
      await loadDetail();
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
      await loadDetail();
      await onUpdated?.();
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const handleCreateBoundSession = async () => {
    if (!work || busyAction) return;
    const targetNodeId = nodeIdRef.current;
    setBusyAction("create_session");
    setError(null);
    try {
      if (onCreateWorkSession) {
        await onCreateWorkSession(work, detail?.linkedCwd ?? null);
        return;
      }
      const matchedWs =
        hostWorkspaces.find(
          (ws) =>
            (detail?.linkedCwd && ws.cwd === detail.linkedCwd) ||
            (work.projectKey &&
              ws.project.toLowerCase() === work.projectKey.toLowerCase()),
        ) ?? hostWorkspaces[0];
      const recommendedRoleId =
        work.status === "shaping"
          ? "planner"
          : work.status === "review"
            ? "reviewer"
            : "orchestrator";
      const created = await bridge.createSession(
        targetNodeId,
        matchedWs?.id,
        undefined,
        { pendingWorkId: work.id, roleId: recommendedRoleId },
      );
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!created) {
        setError("创建新对话失败，请稍后重试");
        return;
      }
      if (bridge.bindSessionToWork) {
        await bridge.bindSessionToWork(targetNodeId, {
          action: "bind",
          sessionId: created.id,
          workId: work.id,
        });
      }
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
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

  const handleReviewRating = async (rating: WorkDecayingReviewRating) => {
    if (!work || !bridge.performWorkAction || busyAction) return;
    const targetNodeId = nodeIdRef.current;
    setBusyAction(`rating:${rating}`);
    setError(null);
    try {
      const res = await bridge.performWorkAction(targetNodeId, {
        workId: work.id,
        action: "review_rating",
        rating,
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok) {
        setError(res.error ?? "记录复习结果失败");
        return;
      }
      setNotice("已记录本次记忆复习，已按规律调整下次复习间隔");
      await loadDetail();
      await onUpdated?.();
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const handleRecurringCheckIn = async (outcome: WorkLifeCheckInOutcome) => {
    if (!work || !bridge.recordWorkLifeCheckIn || busyAction) return;
    const targetNodeId = nodeIdRef.current;
    setBusyAction(`checkin:${outcome}`);
    setError(null);
    try {
      const res = await bridge.recordWorkLifeCheckIn(targetNodeId, {
        workId: work.id,
        outcome,
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok || !res.result) {
        setError(res.error ?? "记录打卡失败");
        return;
      }
      setNotice(
        outcome === "completed"
          ? `今天已完成：连续 ${res.result.currentStreak} 次（历史最佳 ${res.result.bestStreak} 次）`
          : `今天已跳过，历史最佳 ${res.result.bestStreak} 次已保留`,
      );
      await loadDetail();
      await onUpdated?.();
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const handleEnableCadence = async (cadence: "decaying" | "recurring") => {
    if (!work || !bridge.updateWork || busyAction) return;
    const targetNodeId = nodeIdRef.current;
    setBusyAction(`cadence:${cadence}`);
    setError(null);
    try {
      const res = await bridge.updateWork(targetNodeId, {
        workId: work.id,
        cadence,
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (!res.ok) {
        setError(res.error ?? "开启功能失败");
        return;
      }
      await loadDetail();
      await onUpdated?.();
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setBusyAction(null);
      }
    }
  };

  const handleToggleArtifact = async (
    artId: WorkArtifactId,
    kind?: string,
  ) => {
    if (expandedArtId === artId) {
      setExpandedArtId(null);
      return;
    }
    setExpandedArtId(artId);
    if (artContentMap[artId] || !bridge.readWorkArtifact) return;
    const targetNodeId = nodeIdRef.current;
    setArtLoadingId(artId);
    try {
      const res = await bridge.readWorkArtifact(targetNodeId, {
        artifactId: artId,
        layer: "l3",
        maxBytes:
          kind === "media" ? MEDIA_ARTIFACT_PREVIEW_MAX_BYTES : 128 * 1024,
      });
      if (!mountedRef.current || nodeIdRef.current !== targetNodeId) return;
      if (res.ok && res.data) {
        setArtContentMap((prev) => ({ ...prev, [artId]: res.data! }));
      }
    } finally {
      if (mountedRef.current && nodeIdRef.current === targetNodeId) {
        setArtLoadingId(null);
      }
    }
  };

  const childrenWorks = detail?.children ?? [];
  const acceptanceItems = work?.acceptance ?? [];
  const acceptanceDoneMap =
    work?.traits.acceptanceDone && typeof work.traits.acceptanceDone === "object"
      ? (work.traits.acceptanceDone as Readonly<Record<string, unknown>>)
      : {};

  const subTotal =
    childrenWorks.length > 0 ? childrenWorks.length : acceptanceItems.length;
  const subDone =
    childrenWorks.length > 0
      ? childrenWorks.filter((c) => c.status === "done").length
      : acceptanceItems.filter((a) => acceptanceDoneMap[a] === true).length;

  const specLocked = work ? isWorkSpecLocked(work) : false;
  const linkedCwd = detail?.linkedCwd ?? detail?.mount?.rootPath ?? null;

  const reviewStats = useMemo(() => {
    if (!work) return "";
    const cs = work.cadenceState;
    const parts: string[] = [];
    if (typeof cs.stabilityDays === "number" && Number.isFinite(cs.stabilityDays)) {
      parts.push(`当前记忆间隔约 ${cs.stabilityDays.toFixed(1)} 天`);
    }
    const reps =
      typeof cs.reviewCount === "number"
        ? cs.reviewCount
        : typeof cs.reps === "number"
          ? cs.reps
          : 0;
    if (reps > 0) parts.push(`累计复习 ${Math.trunc(reps)} 次`);
    return parts.join(" · ");
  }, [work]);

  const habitStats = useMemo(() => {
    if (!work) return "";
    const cs = work.cadenceState;
    const streak =
      typeof cs.currentStreak === "number"
        ? cs.currentStreak
        : typeof cs.streak === "number"
          ? cs.streak
          : 0;
    const best = typeof cs.bestStreak === "number" ? cs.bestStreak : streak;
    const skips = typeof cs.skipCount === "number" ? cs.skipCount : 0;
    const parts = [`当前连续 ${Math.max(0, Math.trunc(streak))} 次`];
    if (best > 0) parts.push(`历史最佳 ${Math.trunc(best)} 次`);
    if (skips > 0) parts.push(`已跳过 ${Math.trunc(skips)} 次`);
    return parts.join(" · ");
  }, [work]);

  const crumbProject = work?.projectKey?.trim() || workspaces[0] || "";

  return (
    <div className="bridge-home-view" data-testid="work-item-home-view">
      {/* Top 44px Breadcrumb Header */}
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
          {work && !isWorkTerminal(work.status) && bridge.dispatchWork && (
            <button
              type="button"
              className="work-btn work-btn-sm work-btn-primary"
              disabled={busyAction !== null}
              onClick={() => void handleDispatchWork()}
              data-testid="work-home-dispatch-btn"
            >
              <Play size={11} aria-hidden="true" />
              <span>{busyAction === "dispatch" ? "派发中…" : "派发执行"}</span>
            </button>
          )}
          {work &&
            effectiveWorkCwd &&
            codeWorkspaceEnabled &&
            onOpenWorkInspector && (
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-secondary"
                onClick={() =>
                  onOpenWorkInspector({
                    hostId: nodeId,
                    cwd: effectiveWorkCwd,
                    project: work.projectKey ?? undefined,
                    tab: supportsDiff ? "diff" : "files",
                  })
                }
                title={
                  supportsDiff
                    ? `无需进入会话，直接审阅 ${effectiveWorkCwd} 的文件与改动`
                    : `无需进入会话，直接浏览 ${effectiveWorkCwd} 的文件`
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
          {work && (
            <select
              className="bridge-status-select"
              aria-label="事项状态"
              value={work.status}
              disabled={busyAction !== null}
              onChange={(e) => void handleStatusChange(e.target.value as WorkStatus)}
              data-testid="work-home-status-select"
            >
              {BRIDGE_EDITABLE_STATUSES.map((st) => (
                <option key={st} value={st}>
                  {WORK_STATUS_LABEL[st]}
                </option>
              ))}
              {!BRIDGE_EDITABLE_STATUSES.includes(work.status) && (
                <option value={work.status}>
                  {WORK_STATUS_LABEL[work.status]}
                </option>
              )}
            </select>
          )}
          <button
            type="button"
            className="work-icon-btn"
            disabled={loading}
            onClick={() => void loadDetail()}
            aria-label="刷新事项主页"
            title="刷新"
          >
            <RefreshCw size={13} className={loading ? "spin" : ""} />
          </button>
        </div>
      </header>

      {/* Main Scroll Surface */}
      <div className="work-scroll">
        <div className="bridge-home-container">
          {notice && (
            <div className="work-notice-banner tone-info" role="status">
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
            <>
              {/* Title + Cross-workspace badges + Delayed directory mount */}
              <section className="bridge-home-hero">
                <div className="bridge-home-hero-top">
                  <h1 className="bridge-home-title">{work.title}</h1>
                  {work.summary && (
                    <p className="bridge-home-summary">{work.summary}</p>
                  )}
                </div>

                <div className="bridge-home-meta-row">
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
                  </div>

                  {codeWorkspaceEnabled && (
                    <div className="bridge-home-mount-bar">
                      {linkedCwd ? (
                        <>
                          <span className="bridge-mount-path mono" title={linkedCwd}>
                            <FolderGit2 size={12} aria-hidden="true" />
                            <span>{linkedCwd}</span>
                          </span>
                          <button
                            type="button"
                            className="work-btn work-btn-xs work-btn-ghost"
                            disabled={busyAction !== null}
                            onClick={() => void handleUnmountDir()}
                            data-testid="work-home-unmount-btn"
                          >
                            <FolderMinus size={11} aria-hidden="true" />
                            <span>取消关联</span>
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="work-btn work-btn-xs work-btn-secondary"
                          disabled={busyAction !== null}
                          onClick={() => setMountPickerOpen((v) => !v)}
                          data-testid="work-home-mount-trigger"
                        >
                          <Plus size={11} aria-hidden="true" />
                          <span>关联目录</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>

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
                        placeholder="输入本机或远端目录路径，例如 ~/project/metis"
                        value={mountPathInput}
                        onChange={(e) => setMountPathInput(e.target.value)}
                      />
                      <button
                        type="button"
                        className="work-btn work-btn-xs work-btn-primary"
                        disabled={!mountPathInput.trim() || busyAction !== null}
                        onClick={() => void handleMountDir(mountPathInput)}
                      >
                        确定关联
                      </button>
                    </div>
                  </div>
                )}
              </section>

              {/* Single Living 事项说明 (NO duplicate notes tab!) */}
              <section
                className="bridge-home-section"
                data-testid="work-home-spec-section"
              >
                <div className="bridge-section-head">
                  <div className="bridge-section-title-group">
                    <FileText size={14} aria-hidden="true" />
                    <h3 className="bridge-section-title">事项说明</h3>
                    {specLocked && (
                      <span
                        className="bridge-spec-lock-badge"
                        data-testid="work-home-spec-locked"
                      >
                        <Lock size={11} aria-hidden="true" />
                        <span>已锁定你的修改（助手不会覆盖）</span>
                      </span>
                    )}
                  </div>

                  <div className="bridge-section-actions">
                    {specLocked && !editingSpec && (
                      <button
                        type="button"
                        className="work-btn work-btn-xs work-btn-ghost"
                        disabled={busyAction !== null}
                        onClick={() => void handleUnlockSpec()}
                        data-testid="work-home-unlock-spec"
                      >
                        <Unlock size={11} aria-hidden="true" />
                        <span>解除锁定</span>
                      </button>
                    )}
                    {!editingSpec && (
                      <button
                        type="button"
                        className="work-btn work-btn-xs work-btn-secondary"
                        disabled={busyAction !== null}
                        onClick={() => {
                          setDraftSpec(work.livingSpec || "");
                          setEditingSpec(true);
                        }}
                        data-testid="work-home-edit-spec"
                      >
                        <Edit3 size={11} aria-hidden="true" />
                        <span>直接编辑</span>
                      </button>
                    )}
                  </div>
                </div>

                {editingSpec ? (
                  <div className="bridge-spec-editor">
                    <textarea
                      className="bridge-spec-textarea mono"
                      rows={8}
                      value={draftSpec}
                      onChange={(e) => setDraftSpec(e.target.value)}
                      placeholder="用 Markdown 写下背景、目标、约束或关键决策…"
                      data-testid="work-home-spec-textarea"
                    />
                    <div className="bridge-spec-editor-foot">
                      <span className="work-muted-hint">
                        保存后将自动锁定，避免助手在后台意外覆盖你的手写内容
                      </span>
                      <div className="bridge-spec-editor-btns">
                        <button
                          type="button"
                          className="work-btn work-btn-sm work-btn-secondary"
                          disabled={busyAction === "spec"}
                          onClick={() => setEditingSpec(false)}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="work-btn work-btn-sm work-btn-primary"
                          disabled={busyAction === "spec"}
                          onClick={() => void handleSaveSpec()}
                          data-testid="work-home-save-spec"
                        >
                          <Check size={12} aria-hidden="true" />
                          <span>
                            {busyAction === "spec" ? "保存中…" : "保存修改"}
                          </span>
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="bridge-spec-reader">
                    {work.livingSpec && work.livingSpec.trim().length > 0 ? (
                      <MarkdownBody
                        content={work.livingSpec}
                        onOpenFile={handleOpenWorkFile}
                        resolveImageSrc={workImageResolver}
                      />
                    ) : (
                      <div className="work-muted-hint">
                        还没有填写详细说明，点击右上角「直接编辑」补充目标与约束。
                      </div>
                    )}
                  </div>
                )}
              </section>

              {/* Bound Real Sessions + New Session in Work */}
              <section
                className="bridge-home-section"
                data-testid="work-home-sessions-section"
              >
                <div className="bridge-section-head">
                  <div className="bridge-section-title-group">
                    <MessageSquareText size={14} aria-hidden="true" />
                    <h3 className="bridge-section-title">关联对话</h3>
                    <span className="work-count-chip tnum">
                      {boundSessions.length}
                    </span>
                  </div>

                  <div className="bridge-section-actions">
                    {unboundHostSessions.length > 0 && (
                      <button
                        type="button"
                        className="work-btn work-btn-xs work-btn-secondary"
                        onClick={() => setBindPickerOpen((v) => !v)}
                      >
                        <Link2 size={11} aria-hidden="true" />
                        <span>关联已有对话</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="work-btn work-btn-sm work-btn-primary"
                      disabled={busyAction !== null}
                      onClick={() => void handleCreateBoundSession()}
                      data-testid="work-home-new-session"
                    >
                      <MessageSquarePlus size={12} aria-hidden="true" />
                      <span>
                        {busyAction === "create_session"
                          ? "创建中…"
                          : "+ 在此事项下新建对话"}
                      </span>
                    </button>
                  </div>
                </div>

                {bindPickerOpen && unboundHostSessions.length > 0 && (
                  <div className="bridge-bind-picker">
                    {unboundHostSessions.slice(0, 8).map((s) => (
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

                {boundSessions.length === 0 ? (
                  <div className="bridge-empty-inline">
                    暂未关联任何对话。点击右上角「+ 在此事项下新建对话」直接开始执行。
                  </div>
                ) : (
                  <div className="bridge-session-list">
                    {boundSessions.map((s) => (
                      <div key={s.sessionId} className="bridge-session-row">
                        <div className="bridge-session-row-main">
                          <button
                            type="button"
                            className="bridge-session-link"
                            onClick={() =>
                              onSelectSession
                                ? onSelectSession(s.sessionId, nodeId)
                                : void bridge.selectSession(s.sessionId, {
                                    hostId: nodeId,
                                  })
                            }
                          >
                            <span
                              className={`bridge-session-dot is-${s.status}`}
                            />
                            <span className="bridge-session-title">
                              {s.title}
                            </span>
                            {s.model && (
                              <span className="bridge-session-model mono">
                                {s.model}
                              </span>
                            )}
                            {s.updatedLabel && (
                              <span className="work-muted-hint mono tnum">
                                {s.updatedLabel}
                              </span>
                            )}
                            <ArrowRight size={12} aria-hidden="true" />
                          </button>
                          <button
                            type="button"
                            className="work-icon-btn"
                            disabled={busyAction !== null}
                            onClick={() => void handleUnbindSession(s.sessionId)}
                            aria-label="解除对话关联"
                            title="解除对话关联"
                          >
                            <Unlink size={12} />
                          </button>
                        </div>

                        {s.subagents.length > 0 && (
                          <div className="bridge-subagent-chips">
                            {s.subagents.map((sub) => (
                              <button
                                key={sub.id}
                                type="button"
                                className={`bridge-subagent-chip is-${sub.status}`}
                                onClick={() =>
                                  (onOpenSubagent ?? onSelectSession)?.(
                                    sub.id,
                                    nodeId,
                                  )
                                }
                              >
                                <span
                                  className={`bridge-session-dot is-${sub.status}`}
                                />
                                <span>↳ {sub.label}</span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>

              {/* Sub-items & Acceptance Checklist */}
              <section
                className="bridge-home-section"
                data-testid="work-home-subitems-section"
              >
                <div className="bridge-section-head">
                  <div className="bridge-section-title-group">
                    <Check size={14} aria-hidden="true" />
                    <h3 className="bridge-section-title">子项与验收清单</h3>
                    <span className="bridge-subtask-badge tnum">
                      子项 {subDone}/{subTotal} 完成
                    </span>
                  </div>
                </div>

                {childrenWorks.length > 0 && (
                  <div className="bridge-subitem-list">
                    {childrenWorks.map((child) => (
                      <div key={child.id} className="bridge-subitem-row-wrap">
                        <input
                          type="checkbox"
                          className="bridge-subitem-check"
                          checked={child.status === "done"}
                          disabled={busyAction !== null}
                          aria-label={`切换子项「${child.title}」完成状态`}
                          onChange={() => void handleToggleChildStatus(child)}
                          data-testid={`work-home-child-toggle-${child.id}`}
                        />
                        <button
                          type="button"
                          className="bridge-subitem-row"
                          onClick={() => onSelectWork(child.id)}
                        >
                          <WorkStatusMark
                            status={child.status}
                            size={12}
                            decorative
                          />
                          <span className="bridge-subitem-title">
                            {child.title}
                          </span>
                          <span
                            className={`bridge-subitem-status status-${child.status}`}
                          >
                            {WORK_STATUS_LABEL[child.status]}
                          </span>
                          <ArrowRight size={12} aria-hidden="true" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {acceptanceItems.length > 0 && (
                  <div className="bridge-checklist">
                    {acceptanceItems.map((itemText) => {
                      const done = acceptanceDoneMap[itemText] === true;
                      return (
                        <label
                          key={itemText}
                          className={`bridge-check-item ${done ? "is-done" : ""}`}
                        >
                          <input
                            type="checkbox"
                            checked={done}
                            disabled={busyAction !== null}
                            onChange={() => void handleToggleAcceptance(itemText)}
                          />
                          <span>{itemText}</span>
                        </label>
                      );
                    })}
                  </div>
                )}

                <div className="bridge-add-subitem-row">
                  <input
                    type="text"
                    className="work-text-input"
                    placeholder="添加一条新的子事项…"
                    value={newChildTitle}
                    disabled={addingChild}
                    onChange={(e) => setNewChildTitle(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void handleAddChildWork();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="work-btn work-btn-sm work-btn-secondary"
                    disabled={addingChild || !newChildTitle.trim()}
                    onClick={() => void handleAddChildWork()}
                  >
                    <Plus size={12} aria-hidden="true" />
                    <span>{addingChild ? "添加中…" : "添加子项"}</span>
                  </button>
                </div>
              </section>

              {/* Execution Leases (VCS-agnostic isolation checkouts) */}
              {(detail?.leases?.length ?? 0) > 0 && (
                <section
                  className="bridge-home-section"
                  data-testid="work-home-leases-section"
                >
                  <div className="bridge-section-head">
                    <div className="bridge-section-title-group">
                      <FolderGit2 size={14} aria-hidden="true" />
                      <h3 className="bridge-section-title">执行环境租约</h3>
                      <span className="work-count-chip tnum">
                        {detail!.leases!.length}
                      </span>
                    </div>
                  </div>
                  <div className="bridge-leases-list">
                    {detail!.leases!.map((lease) => (
                      <div
                        key={lease.id}
                        className={`bridge-lease-row is-${lease.status}`}
                        data-testid={`work-home-lease-${lease.id}`}
                      >
                        <div className="bridge-lease-main">
                          <span className="work-micro-tag tone-muted">
                            {WORK_ISOLATION_LABEL[lease.isolationKind]}
                          </span>
                          <span className="work-micro-tag tone-muted">
                            {lease.access === "read_only" ? "只读" : "读写"}
                          </span>
                          <span
                            className="bridge-lease-path mono"
                            title={lease.checkoutPath}
                          >
                            {lease.checkoutPath}
                          </span>
                          {lease.refName && (
                            <span className="work-micro-tag tone-muted mono">
                              {lease.refName}
                            </span>
                          )}
                        </div>
                        <div className="bridge-lease-meta mono tnum">
                          <span>
                            {LEASE_STATUS_LABEL[lease.status] ?? lease.status}
                          </span>
                          <span>{formatBridgeRelativeTime(lease.createdAt)}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              {/* Upstream Blockers, Downstream Impacted & 1-Hop Interactive Neighborhood Subgraph */}
              {(hasNeighborhoodEdges ||
                relations.upstream.length > 0 ||
                relations.downstream.length > 0 ||
                relations.conflicts.length > 0 ||
                Boolean(bridge.mutateWorkEdge)) && (
                <section
                  className="bridge-home-section"
                  data-testid="work-home-deps-section"
                >
                  <div className="bridge-section-head">
                    <div className="bridge-section-title-group">
                      <GitBranch size={14} aria-hidden="true" />
                      <h3 className="bridge-section-title">前后依赖与关联</h3>
                    </div>
                    {bridge.mutateWorkEdge && allWorks.length > 1 && (
                      <button
                        type="button"
                        className="work-btn work-btn-xs work-btn-secondary"
                        onClick={() => setEdgeFormOpen((v) => !v)}
                        data-testid="work-home-edge-add-trigger"
                      >
                        <Plus size={11} aria-hidden="true" />
                        <span>管理关联</span>
                      </button>
                    )}
                  </div>

                  {edgeFormOpen && bridge.mutateWorkEdge && (
                    <div
                      className="work-inline-panel stacked"
                      data-testid="work-home-edge-form"
                    >
                      <div className="work-inline-row">
                        <select
                          className="work-select-mini"
                          aria-label="关系方向"
                          value={edgeDirection}
                          onChange={(e) =>
                            setEdgeDirection(
                              e.target.value as "upstream" | "downstream",
                            )
                          }
                        >
                          <option value="upstream">前置依赖（对方阻塞我）</option>
                          <option value="downstream">下游依赖（我阻塞对方）</option>
                        </select>
                        <select
                          className="work-select-mini"
                          aria-label="关系类型"
                          value={edgeKind}
                          onChange={(e) =>
                            setEdgeKind(e.target.value as WorkEdgeKind)
                          }
                        >
                          <option value="blocks">阻塞</option>
                          <option value="relates_to">关联</option>
                          <option value="contradicts">分歧</option>
                        </select>
                        <select
                          className="work-select-input"
                          aria-label="目标事项"
                          value={edgeTargetId}
                          onChange={(e) => setEdgeTargetId(e.target.value)}
                        >
                          <option value="">选择关联事项…</option>
                          {allWorks
                            .filter((w) => w.id !== work.id)
                            .map((w) => (
                              <option key={w.id} value={w.id}>
                                {w.title}
                              </option>
                            ))}
                        </select>
                      </div>
                      <div className="work-inline-row">
                        <input
                          type="text"
                          className="work-text-input"
                          placeholder="说明原因（可选）"
                          value={edgeReason}
                          onChange={(e) => setEdgeReason(e.target.value)}
                        />
                        <button
                          type="button"
                          className="work-btn work-btn-xs work-btn-primary"
                          disabled={!edgeTargetId || busyAction !== null}
                          onClick={() => void handleAddEdge()}
                          data-testid="work-home-edge-submit"
                        >
                          添加关系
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

                  {(relations.upstream.length > 0 ||
                    relations.downstream.length > 0 ||
                    relations.conflicts.length > 0) && (
                    <div className="bridge-deps-grid">
                      {relations.upstream.length > 0 && (
                        <div className="bridge-deps-col">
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
                                      size={12}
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
                                  <ArrowRight size={12} aria-hidden="true" />
                                </button>
                                {bridge.mutateWorkEdge && (
                                  <button
                                    type="button"
                                    className="work-icon-btn"
                                    disabled={busyAction !== null}
                                    onClick={() =>
                                      void handleRemoveEdge(
                                        u.id,
                                        work.id,
                                        "blocks",
                                      )
                                    }
                                    aria-label={`移除前置依赖 ${u.title}`}
                                    title="移除关系"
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
                        <div className="bridge-deps-col">
                          <div className="bridge-deps-label">下游受影响事项</div>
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
                                      size={12}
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
                                  <ArrowRight size={12} aria-hidden="true" />
                                </button>
                                {bridge.mutateWorkEdge && (
                                  <button
                                    type="button"
                                    className="work-icon-btn"
                                    disabled={busyAction !== null}
                                    onClick={() =>
                                      void handleRemoveEdge(
                                        work.id,
                                        d.id,
                                        "blocks",
                                      )
                                    }
                                    aria-label={`移除下游依赖 ${d.title}`}
                                    title="移除关系"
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
                        <div className="bridge-deps-col">
                          <div className="bridge-deps-label">替代 / 分歧关系</div>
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
                                <span className="bridge-dep-title">
                                  {c.title}
                                </span>
                                <ArrowRight size={12} aria-hidden="true" />
                              </button>
                              {bridge.mutateWorkEdge && (
                                <button
                                  type="button"
                                  className="work-icon-btn"
                                  disabled={busyAction !== null}
                                  onClick={() =>
                                    void handleRemoveEdge(
                                      c.fromId,
                                      c.toId,
                                      c.kind,
                                    )
                                  }
                                  aria-label={`移除关系 ${c.title}`}
                                  title="移除关系"
                                >
                                  <X size={11} />
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </section>
              )}

              {/* Pack-Gated Slot 1: Spaced Review (ONLY when spaced_review pack is installed) */}
              {spacedReviewEnabled && (
                <section
                  className="bridge-home-section is-pack-slot"
                  data-testid="pack-slot-spaced-review"
                >
                  <div className="bridge-section-head">
                    <div className="bridge-section-title-group">
                      <Sparkles size={14} aria-hidden="true" />
                      <h3 className="bridge-section-title">复习记忆</h3>
                      {reviewStats && (
                        <span className="work-muted-hint">{reviewStats}</span>
                      )}
                    </div>
                  </div>
                  {work.cadence === "decaying" ? (
                    <div className="bridge-pack-btn-row">
                      {REVIEW_RATING_BUTTONS.map((btn) => (
                        <button
                          key={btn.rating}
                          type="button"
                          className="work-btn work-btn-sm work-btn-secondary"
                          disabled={busyAction !== null}
                          onClick={() => void handleReviewRating(btn.rating)}
                          data-testid={`work-review-rate-${btn.rating}`}
                        >
                          {btn.label}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="bridge-pack-enable-row">
                      <span className="work-muted-hint">
                        当前事项尚未启用间隔复习计划
                      </span>
                      <button
                        type="button"
                        className="work-btn work-btn-xs work-btn-secondary"
                        disabled={busyAction !== null}
                        onClick={() => void handleEnableCadence("decaying")}
                      >
                        开启间隔复习
                      </button>
                    </div>
                  )}
                </section>
              )}

              {/* Pack-Gated Slot 2: Recurring Habits (ONLY when recurring_habits pack is installed) */}
              {recurringHabitsEnabled && (
                <section
                  className="bridge-home-section is-pack-slot"
                  data-testid="pack-slot-recurring-habits"
                >
                  <div className="bridge-section-head">
                    <div className="bridge-section-title-group">
                      <CalendarCheck size={14} aria-hidden="true" />
                      <h3 className="bridge-section-title">周期记录</h3>
                      {habitStats && (
                        <span className="work-muted-hint">{habitStats}</span>
                      )}
                    </div>
                  </div>
                  {work.cadence === "recurring" ? (
                    <div className="bridge-pack-btn-row">
                      <button
                        type="button"
                        className="work-btn work-btn-sm work-btn-primary"
                        disabled={busyAction !== null}
                        onClick={() => void handleRecurringCheckIn("completed")}
                        data-testid="work-habit-completed"
                      >
                        今天完成
                      </button>
                      <button
                        type="button"
                        className="work-btn work-btn-sm work-btn-secondary"
                        disabled={busyAction !== null}
                        onClick={() => void handleRecurringCheckIn("skipped")}
                        data-testid="work-habit-skipped"
                      >
                        今天跳过
                      </button>
                    </div>
                  ) : (
                    <div className="bridge-pack-enable-row">
                      <span className="work-muted-hint">
                        当前事项尚未设为周期习惯
                      </span>
                      <button
                        type="button"
                        className="work-btn work-btn-xs work-btn-secondary"
                        disabled={busyAction !== null}
                        onClick={() => void handleEnableCadence("recurring")}
                      >
                        开启周期记录
                      </button>
                    </div>
                  )}
                </section>
              )}

              {/* Runs & Stage-Grouped Artifacts Timeline (superseding retired L3 modal) */}
              {((detail?.runs.length ?? 0) > 0 ||
                (detail?.artifacts.length ?? 0) > 0 ||
                (detail?.heritagePreview.items.length ?? 0) > 0) && (
                <section
                  className="bridge-home-section"
                  data-testid="work-home-runs-section"
                >
                  <div className="bridge-section-head">
                    <div className="bridge-section-title-group">
                      <FileText size={14} aria-hidden="true" />
                      <h3 className="bridge-section-title">
                        运行轨迹与分阶段产出
                      </h3>
                    </div>
                    {(work.status === "composted" ||
                      work.status === "superseded") && (
                      <button
                        type="button"
                        className="work-btn work-btn-xs work-btn-accent"
                        disabled={busyAction !== null}
                        onClick={() => void handleInheritToNew()}
                        data-testid="work-home-inherit-btn"
                      >
                        <Sprout size={11} aria-hidden="true" />
                        <span>复用经验新建事项</span>
                      </button>
                    )}
                  </div>

                  {detail && detail.runs.length > 0 && (
                    <div className="bridge-runs-timeline">
                      <div className="bridge-deps-label">
                        执行与复核记录 ({detail.runs.length})
                      </div>
                      {detail.runs.map((run) => (
                        <div
                          key={run.id}
                          className={`bridge-run-row status-${run.status}`}
                          data-testid={`work-home-run-${run.id}`}
                        >
                          <div className="bridge-run-left">
                            <Bot size={12} aria-hidden="true" />
                            <span className="work-micro-tag tone-muted">
                              {RUN_KIND_LABEL[run.kind] ?? run.kind}
                            </span>
                            <span className="bridge-run-summary">
                              {run.summary ||
                                formatWorkExecutorLabel(run.executorId)}
                            </span>
                          </div>
                          <div className="bridge-run-meta mono tnum">
                            {run.stage && (
                              <span>{WORK_STATUS_LABEL[run.stage]}</span>
                            )}
                            <span>{formatWorkRunStatusLabel(run.status)}</span>
                            <span>{formatBridgeRelativeTime(run.startedAt)}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {detail && detail.artifacts.length > 0 && (
                    <div className="bridge-stage-artifacts-groups">
                      {WORK_MAINLINE_STAGES.map((stage: WorkMainlineStage) => {
                        const stageItems = detail.artifacts.filter(
                          (art) =>
                            resolveArtifactMainlineStage(
                              art.stage,
                              art.kind,
                              work.status,
                            ) === stage,
                        );
                        if (stageItems.length === 0) return null;
                        return (
                          <div key={stage} className="bridge-stage-art-group">
                            <div className="bridge-deps-label">
                              {WORK_STAGE_SHORT_LABEL[stage]}阶段 (
                              {stageItems.length})
                            </div>
                            <div className="bridge-outputs-list">
                              {stageItems.map((art) => {
                                const isOpen = expandedArtId === art.id;
                                const loaded = artContentMap[art.id];
                                const cas = loaded?.cas;
                                const isBinaryOrMedia =
                                  art.kind === "media" ||
                                  cas?.encoding === "base64";
                                const safeImgUrl =
                                  isBinaryOrMedia &&
                                  cas &&
                                  !cas.truncated &&
                                  cas.encoding === "base64" &&
                                  cas.content
                                    ? buildSafeImageDataUrl(
                                        cas.content,
                                        cas.mimeType ??
                                          art.mimeType ??
                                          "image/png",
                                      )
                                    : null;

                                return (
                                  <div
                                    key={art.id}
                                    className="bridge-output-item"
                                  >
                                    <button
                                      type="button"
                                      className="bridge-output-head"
                                      onClick={() =>
                                        void handleToggleArtifact(
                                          art.id,
                                          art.kind,
                                        )
                                      }
                                    >
                                      {isOpen ? (
                                        <ChevronDown
                                          size={12}
                                          aria-hidden="true"
                                        />
                                      ) : (
                                        <ChevronRight
                                          size={12}
                                          aria-hidden="true"
                                        />
                                      )}
                                      <span className="work-micro-tag tone-muted">
                                        {WORK_ARTIFACT_KIND_LABEL[art.kind]}
                                      </span>
                                      <span className="bridge-output-title">
                                        {art.title}
                                      </span>
                                      {art.originRoleId && (
                                        <span
                                          className="work-micro-tag tone-muted"
                                          title={art.originRoleId}
                                        >
                                          {formatWorkRoleLabel(
                                            art.originRoleId,
                                          )}
                                        </span>
                                      )}
                                      <span className="work-muted-hint mono tnum">
                                        {formatBridgeRelativeTime(art.createdAt)}
                                      </span>
                                    </button>
                                    {isOpen && (
                                      <div className="bridge-output-body">
                                        {artLoadingId === art.id ? (
                                          <span className="work-muted-hint">
                                            正在读取文档内容…
                                          </span>
                                        ) : isBinaryOrMedia ? (
                                          safeImgUrl ? (
                                            <img
                                              src={safeImgUrl}
                                              alt={art.title}
                                              className="work-stage-media-preview"
                                            />
                                          ) : (
                                            <div
                                              className="work-muted-hint"
                                              data-testid="work-media-preview-fallback"
                                            >
                                              该附件过大或格式暂不支持内联预览
                                            </div>
                                          )
                                        ) : cas?.content ? (
                                          <MarkdownBody
                                            content={cas.content}
                                            compact
                                            onOpenFile={
                                              handleOpenExpandedArtifactFile
                                            }
                                            resolveImageSrc={
                                              expandedArtifactImageResolver
                                            }
                                          />
                                        ) : (
                                          <p>{art.l1Summary}</p>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {detail && detail.heritagePreview.items.length > 0 && (
                    <div className="bridge-refs-block">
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
              )}

              {/* Plain 历史记录 */}
              <section className="bridge-home-section">
                <button
                  type="button"
                  className="bridge-section-head bridge-section-collapse-btn"
                  aria-expanded={historyOpen}
                  onClick={() => setHistoryOpen((v) => !v)}
                >
                  <div className="bridge-section-title-group">
                    <History size={14} aria-hidden="true" />
                    <h3 className="bridge-section-title">历史记录</h3>
                    <span className="work-count-chip tnum">
                      {detail?.events.length ?? 0}
                    </span>
                  </div>
                  {historyOpen ? (
                    <ChevronDown size={14} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={14} aria-hidden="true" />
                  )}
                </button>

                {historyOpen && (
                  <div className="bridge-history-list">
                    {!detail || detail.events.length === 0 ? (
                      <div className="work-muted-hint">暂无历史记录</div>
                    ) : (
                      [...detail.events].reverse().map((evt) => (
                        <div key={evt.id} className="bridge-history-row">
                          <span className="bridge-history-text">
                            {formatWorkEventHuman(evt)}
                          </span>
                          <span className="work-muted-hint mono tnum">
                            {formatBridgeRelativeTime(evt.ts)}
                          </span>
                        </div>
                      ))
                    )}
                  </div>
                )}
              </section>

              {/* Calm destructive footer actions */}
              {onRequestFriction &&
                work.status !== "composted" &&
                work.status !== "superseded" && (
                  <div className="bridge-home-danger-foot">
                    <button
                      type="button"
                      className="work-btn work-btn-xs work-btn-ghost"
                      onClick={() =>
                        onRequestFriction("supersede", work, detail?.card)
                      }
                    >
                      <RotateCcw size={11} aria-hidden="true" />
                      <span>替换为新方案</span>
                    </button>
                    <button
                      type="button"
                      className="work-btn work-btn-xs work-btn-ghost"
                      onClick={() =>
                        onRequestFriction("compost", work, detail?.card)
                      }
                    >
                      <Archive size={11} aria-hidden="true" />
                      <span>放弃并归档</span>
                    </button>
                  </div>
                )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
