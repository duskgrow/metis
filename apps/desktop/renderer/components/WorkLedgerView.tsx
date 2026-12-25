import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  BookOpen,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  GitBranch,
  LayoutGrid,
  MessageSquare,
  Package,
  Plus,
  RefreshCw,
  Send,
  Server,
  Sparkles,
  WifiOff,
  X,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import type {
  OpenFileReferenceOptions,
  ParsedFileReference,
} from "../bridge/path-utils";
import type {
  ApprovalDecision,
  BridgePendingInteractionDto,
  DesktopSnapshot,
  ElicitationReplyPayload,
  PendingInteractionTarget,
  SessionItem,
  WorkActionRequest,
  WorkArtifactId,
  WorkAskQuoteContextDto,
  WorkConflictResolution,
  WorkGlassBoxCardDto,
  WorkGraphResponse,
  WorkId,
  WorkLensKind,
  WorkLensView,
  WorkLifeCheckInOutcome,
  WorkRecordDto,
  WorkWorkspaceDriverKind,
} from "../bridge/types";
import { CapabilityPacksModal } from "./CapabilityPacksModal";
import { PendingEnvelopeCard } from "./PendingEnvelopeCard";
import { WorkFrictionConfirm, type WorkFrictionConfirmResult, type WorkFrictionPayload } from "./WorkFrictionConfirm";
import { WorkGlassCard } from "./WorkGlassCard";
import { WorkGraphView } from "./WorkGraphView";
import { WorkItemHomeView } from "./WorkItemHomeView";
import { WorkL3Drawer } from "./WorkL3Drawer";
import { WorkLensPanel } from "./WorkLensPanel";
import { WorkStatusMark } from "./WorkStatusMark";
import {
  DEFAULT_CAPABILITY_PACKS,
  buildFallbackBridgeResponse,
  formatBridgeClockTime,
  formatBridgeRelativeTime,
  mergeBridgePendingInteractions,
} from "./bridge-view-utils";
import { WORK_STATUS_LABEL } from "./work-view-utils";

type LedgerTab = "overview" | "graph" | "lenses";

export interface WorkLedgerAskRequest {
  readonly work?: WorkRecordDto;
  readonly prompt?: string;
  readonly quote?: WorkAskQuoteContextDto;
  readonly hostId?: string;
}

export interface WorkLedgerViewProps {
  readonly snapshot: DesktopSnapshot;
  readonly selectedWorkId: WorkId | null;
  readonly quickCaptureFocusNonce?: number;
  readonly onSelectWorkId: (workId: WorkId | null) => void;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onCreateWorkSession?: (
    work: WorkRecordDto,
    cwd?: string | null,
    hostId?: string,
  ) => Promise<void> | void;
  readonly onOpenSubagent?: (subagentId: string) => void;
  readonly onOpenPacks?: (hostId?: string) => void;
  readonly onAskMetis?: (req: WorkLedgerAskRequest) => void;
  readonly onOpenFile?: (
    target: ParsedFileReference,
    options?: OpenFileReferenceOptions,
  ) => void;
  readonly onAnswerPendingQuestion?: (
    questionId: string,
    answer: string,
    target?: PendingInteractionTarget,
  ) => Promise<boolean | void> | void;
  readonly onResolvePermission?: (
    approvalId: string,
    decision: ApprovalDecision,
    redirectNote?: string,
    target?: PendingInteractionTarget,
  ) => Promise<boolean | void> | void;
  readonly onRespondElicitation?: (
    requestId: string,
    reply: ElicitationReplyPayload,
    target?: PendingInteractionTarget,
  ) => Promise<boolean | void> | void;
  readonly onReconnectHost?: (hostId: string) => void;
}

interface LedgerBanner {
  readonly tone: "info" | "warn" | "error";
  readonly text: string;
}

const LENS_TABS: readonly { readonly id: WorkLensKind; readonly label: string }[] = [
  { id: "learning", label: "间隔复习" },
  { id: "life", label: "周期习惯" },
  { id: "evolution", label: "演进建议" },
];

function resolveConflictResolutionFromActionId(
  actionId: string,
): WorkConflictResolution {
  if (actionId === "compost_self" || actionId === "resolve_keep_old") {
    return "compost_self";
  }
  if (actionId === "keep_both") {
    return "keep_both";
  }
  return "supersede_peer";
}

export function WorkLedgerView({
  snapshot,
  selectedWorkId,
  quickCaptureFocusNonce = 0,
  onSelectWorkId,
  onSelectSession,
  onCreateWorkSession,
  onOpenSubagent,
  onOpenPacks,
  onAskMetis,
  onOpenFile,
  onAnswerPendingQuestion,
  onResolvePermission,
  onRespondElicitation,
  onReconnectHost,
}: WorkLedgerViewProps) {
  const { bridge } = useMetisBridge();

  const defaultHostId = useMemo(() => {
    const activeSessionHost = snapshot.activeSessionId
      ? snapshot.sessions.find((s) => s.id === snapshot.activeSessionId)?.hostId
      : undefined;
    if (
      activeSessionHost &&
      snapshot.hosts.some((h) => h.id === activeSessionHost)
    ) {
      return activeSessionHost;
    }
    if (
      snapshot.activeWorkspace?.hostId &&
      snapshot.hosts.some((h) => h.id === snapshot.activeWorkspace!.hostId)
    ) {
      return snapshot.activeWorkspace.hostId;
    }
    const online = snapshot.hosts.find((h) => h.status === "online");
    return online?.id ?? snapshot.hosts[0]?.id ?? "";
  }, [
    snapshot.activeSessionId,
    snapshot.activeWorkspace,
    snapshot.hosts,
    snapshot.sessions,
  ]);

  const [selectedHostId, setSelectedHostId] = useState(defaultHostId);
  const [ledgerTab, setLedgerTab] = useState<LedgerTab>("overview");
  const [expandedWorkId, setExpandedWorkId] = useState<WorkId | null>(null);
  const [detailDrawerTarget, setDetailDrawerTarget] = useState<{
    readonly workId: WorkId;
    readonly artifactId?: WorkArtifactId;
  } | null>(null);
  const [packsModalOpen, setPacksModalOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busyWorkId, setBusyWorkId] = useState<WorkId | null>(null);
  const [banner, setBanner] = useState<LedgerBanner | null>(null);
  const [deferredIds, setDeferredIds] = useState<readonly string[]>([]);
  const [feedOpen, setFeedOpen] = useState(false);
  const [quickInput, setQuickInput] = useState("");
  const [quickWorkspace, setQuickWorkspace] = useState("");
  const [creatingQuick, setCreatingQuick] = useState(false);
  const [promotingSessionId, setPromotingSessionId] = useState<string | null>(null);

  // Graph state
  const [graphData, setGraphData] = useState<WorkGraphResponse | null>(null);
  const [graphLoading, setGraphLoading] = useState(false);
  const [graphProject, setGraphProject] = useState("");
  const [graphIncludeTerminal, setGraphIncludeTerminal] = useState(false);
  const [graphDirection, setGraphDirection] = useState<"LR" | "TD">("LR");

  // Lens state
  const [lensKind, setLensKind] = useState<WorkLensKind>("learning");
  const [lensLoading, setLensLoading] = useState(false);
  const [lensUnsupported, setLensUnsupported] = useState(false);
  const [lensError, setLensError] = useState<string | null>(null);
  const [lensView, setLensView] = useState<WorkLensView | null>(null);
  const [evolving, setEvolving] = useState(false);

  // Friction confirmation modal state
  const [frictionRequest, setFrictionRequest] =
    useState<WorkFrictionPayload | null>(null);
  const [frictionError, setFrictionError] = useState<string | null>(null);
  const [frictionBusy, setFrictionBusy] = useState(false);

  const mountedRef = useRef(true);
  const loadReqSeqRef = useRef(0);
  const lastQuickFocusNonceRef = useRef(0);
  const quickInputRef = useRef<HTMLInputElement | null>(null);
  const offlineRecoveryKeyRef = useRef<string | null>(null);

  const effectiveHostId =
    selectedHostId && snapshot.hosts.some((h) => h.id === selectedHostId)
      ? selectedHostId
      : defaultHostId;
  const effectiveHostIdRef = useRef(effectiveHostId);
  effectiveHostIdRef.current = effectiveHostId;
  const prevHostIdRef = useRef(effectiveHostId);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!selectedHostId && defaultHostId) {
      setSelectedHostId(defaultHostId);
    }
  }, [defaultHostId, selectedHostId]);

  useEffect(() => {
    if (prevHostIdRef.current === effectiveHostId) return;
    prevHostIdRef.current = effectiveHostId;
    offlineRecoveryKeyRef.current = null;
    loadReqSeqRef.current += 1;
    setBanner(null);
    setBusyWorkId(null);
    setDeferredIds([]);
    setExpandedWorkId(null);
    setDetailDrawerTarget(null);
    setFrictionRequest(null);
    setFrictionError(null);
    setFrictionBusy(false);
    setGraphData(null);
    setLensView(null);
    setLensError(null);
    setLensUnsupported(false);
    setPacksModalOpen(false);
    onSelectWorkId(null);
  }, [effectiveHostId, onSelectWorkId]);

  useEffect(() => {
    if (!quickCaptureFocusNonce || quickCaptureFocusNonce <= lastQuickFocusNonceRef.current) {
      return;
    }
    lastQuickFocusNonceRef.current = quickCaptureFocusNonce;
    setLedgerTab("overview");
    requestAnimationFrame(() => {
      quickInputRef.current?.focus();
    });
  }, [quickCaptureFocusNonce]);

  const activeHost = useMemo(
    () => snapshot.hosts.find((h) => h.id === effectiveHostId) ?? null,
    [effectiveHostId, snapshot.hosts],
  );
  const hostWorkState = effectiveHostId
    ? snapshot.workByNode?.[effectiveHostId]
    : undefined;
  const works = hostWorkState?.works ?? [];
  const cardsByWorkId = hostWorkState?.cardsByWorkId ?? {};
  const hostGraph = graphData ?? hostWorkState?.graph ?? null;

  const bridgeData = useMemo(
    () =>
      hostWorkState?.bridge ??
      buildFallbackBridgeResponse({
        works,
        cardsByWorkId,
        graph: hostWorkState?.graph,
        sessions: snapshot.sessions,
        hostId: effectiveHostId,
      }),
    [
      cardsByWorkId,
      effectiveHostId,
      hostWorkState?.bridge,
      hostWorkState?.graph,
      snapshot.sessions,
      works,
    ],
  );

  const allKnownWorks = useMemo(() => {
    const map = new Map<WorkId, WorkRecordDto>();
    for (const w of works) map.set(w.id, w);
    for (const c of bridgeData.connectedClusters) {
      for (const n of c.nodes) map.set(n.work.id, n.work);
    }
    for (const n of bridgeData.standaloneWorks) {
      map.set(n.work.id, n.work);
    }
    return [...map.values()];
  }, [bridgeData.connectedClusters, bridgeData.standaloneWorks, works]);

  const worksById = useMemo(
    () => new Map<WorkId, WorkRecordDto>(allKnownWorks.map((w) => [w.id, w])),
    [allKnownWorks],
  );

  const allProjects = useMemo(() => {
    const set = new Set<string>();
    for (const w of allKnownWorks) {
      if (w.projectKey?.trim()) set.add(w.projectKey.trim());
    }
    for (const entry of activeHost?.workspaceEntries ?? []) {
      if (entry.project.trim()) set.add(entry.project.trim());
    }
    for (const proj of activeHost?.projects ?? []) {
      if (proj.trim()) set.add(proj.trim());
    }
    return [...set].sort();
  }, [activeHost?.projects, activeHost?.workspaceEntries, allKnownWorks]);

  const installedPacks =
    bridgeData.installedPacks.length > 0
      ? bridgeData.installedPacks
      : DEFAULT_CAPABILITY_PACKS;
  const installedPacksCount = useMemo(
    () => installedPacks.filter((p) => p.installed).length,
    [installedPacks],
  );

  const loadHostWorkData = useCallback(
    async (hostId: string) => {
      if (!hostId) return;
      const seq = (loadReqSeqRef.current += 1);
      setRefreshing(true);
      try {
        const tasks: Array<Promise<unknown>> = [];
        if (bridge.loadWorkBridge) tasks.push(bridge.loadWorkBridge(hostId));
        if (bridge.loadWorkDigest) tasks.push(bridge.loadWorkDigest(hostId));
        if (tasks.length > 0) await Promise.allSettled(tasks);
      } finally {
        if (
          mountedRef.current &&
          effectiveHostIdRef.current === hostId &&
          loadReqSeqRef.current === seq
        ) {
          setRefreshing(false);
        }
      }
    },
    [bridge],
  );

  const loadGraph = useCallback(
    async (hostId: string) => {
      if (!hostId || !bridge.getWorkGraph) return;
      setGraphLoading(true);
      try {
        const res = await bridge.getWorkGraph(hostId, {
          ...(graphProject ? { projectKey: graphProject } : {}),
          includeTerminal: graphIncludeTerminal,
          direction: graphDirection,
        });
        if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
        if (res.ok && res.graph) {
          setGraphData(res.graph);
        }
      } finally {
        if (mountedRef.current && effectiveHostIdRef.current === hostId) {
          setGraphLoading(false);
        }
      }
    },
    [bridge, graphDirection, graphIncludeTerminal, graphProject],
  );

  const loadLens = useCallback(
    async (hostId: string, kind: WorkLensKind) => {
      if (!hostId || !bridge.getWorkLens) return;
      setLensLoading(true);
      setLensError(null);
      setLensUnsupported(false);
      try {
        const res = await bridge.getWorkLens(hostId, kind);
        if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
        if (res.supported === false) {
          setLensUnsupported(true);
          setLensView(null);
          return;
        }
        if (!res.ok || !res.data) {
          setLensError(res.error ?? "载入视图失败");
          setLensView(null);
          return;
        }
        setLensView(res.data.view);
      } finally {
        if (mountedRef.current && effectiveHostIdRef.current === hostId) {
          setLensLoading(false);
        }
      }
    },
    [bridge],
  );

  const activeHostStatus = activeHost?.status;
  const hostWorkStatus = hostWorkState?.status;

  useEffect(() => {
    if (
      activeHostStatus !== "online" ||
      hostWorkStatus === "ready" ||
      hostWorkStatus === "unsupported"
    ) {
      offlineRecoveryKeyRef.current = null;
    }
    if (!effectiveHostId || !activeHostStatus || activeHostStatus === "offline") {
      return;
    }
    if (activeHostStatus === "online") {
      if (
        !hostWorkStatus ||
        hostWorkStatus === "idle" ||
        hostWorkStatus === "offline"
      ) {
        if (hostWorkStatus === "offline") {
          const recoveryKey = `${effectiveHostId}:${activeHostStatus}`;
          if (offlineRecoveryKeyRef.current === recoveryKey) return;
          offlineRecoveryKeyRef.current = recoveryKey;
        }
        void loadHostWorkData(effectiveHostId);
      } else if (
        hostWorkStatus === "ready" &&
        hostWorkState?.bridge === undefined &&
        bridge.loadWorkBridge
      ) {
        void bridge.loadWorkBridge(effectiveHostId);
      }
    }
  }, [
    activeHostStatus,
    bridge,
    effectiveHostId,
    hostWorkState?.bridge,
    hostWorkStatus,
    loadHostWorkData,
  ]);

  useEffect(() => {
    if (ledgerTab === "graph" && effectiveHostId && activeHostStatus === "online") {
      void loadGraph(effectiveHostId);
    }
  }, [activeHostStatus, effectiveHostId, ledgerTab, loadGraph]);

  useEffect(() => {
    if (ledgerTab === "lenses" && effectiveHostId && activeHostStatus === "online") {
      void loadLens(effectiveHostId, lensKind);
    }
  }, [activeHostStatus, effectiveHostId, ledgerTab, lensKind, loadLens]);

  const allMergedPending = useMemo(
    () =>
      mergeBridgePendingInteractions({
        serverPending: bridgeData.pendingInteractions,
        sessions: snapshot.sessions,
        pendingApprovalsBySession: snapshot.pendingApprovalsBySession,
        pendingQuestionsBySession: snapshot.pendingQuestionsBySession,
        sessionBindings: bridgeData.sessionBindings,
        worksById,
        hostId: effectiveHostId,
      }),
    [
      bridgeData.pendingInteractions,
      bridgeData.sessionBindings,
      effectiveHostId,
      snapshot.pendingApprovalsBySession,
      snapshot.pendingQuestionsBySession,
      snapshot.sessions,
      worksById,
    ],
  );

  const visiblePending = useMemo(
    () => allMergedPending.filter((p) => !deferredIds.includes(p.id)),
    [allMergedPending, deferredIds],
  );

  const hostSessions = useMemo(
    () =>
      snapshot.sessions.filter(
        (s) => !s.archived && (!effectiveHostId || s.hostId === effectiveHostId),
      ),
    [effectiveHostId, snapshot.sessions],
  );

  const unboundHostSessions = useMemo(
    () =>
      hostSessions
        .filter(
          (s) =>
            s.origin !== "subagent" &&
            s.origin !== "sidecar" &&
            !s.isDraft &&
            !s.id.startsWith("draft:") &&
            !bridgeData.sessionBindings[s.id],
        )
        .sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0)),
    [bridgeData.sessionBindings, hostSessions],
  );

  const hasAnyWorks =
    bridgeData.connectedClusters.length > 0 ||
    bridgeData.standaloneWorks.length > 0;

  const isHydrating =
    snapshot.bootStatus === "booting" ||
    (snapshot.hosts.length > 0 &&
      !hostWorkState &&
      activeHost?.status !== "offline") ||
    hostWorkState?.status === "loading" ||
    (activeHost?.status === "online" &&
      hostWorkState?.status === "offline" &&
      refreshing);
  const isOffline =
    activeHost?.status === "offline" ||
    (activeHost?.status !== "online" && hostWorkState?.status === "offline");
  const isUnsupported = hostWorkState?.status === "unsupported";
  const isError = hostWorkState?.status === "error";

  const alternateOnlineHost = snapshot.hosts.find(
    (h) => h.id !== effectiveHostId && h.status === "online",
  );

  const handleOpenPacks = () => {
    if (onOpenPacks) {
      onOpenPacks(effectiveHostIdRef.current);
    } else {
      setPacksModalOpen(true);
    }
  };

  const handleQuickCreate = async () => {
    const hostId = effectiveHostIdRef.current;
    const clean = quickInput.trim();
    if (!clean || creatingQuick || !hostId || !bridge.createWork) return;
    setCreatingQuick(true);
    setBanner(null);
    try {
      const res = await bridge.createWork(hostId, {
        title: clean,
        projectKey: quickWorkspace.trim() || null,
      });
      if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
      if (!res.ok || !res.result) {
        setBanner({ tone: "error", text: res.error ?? "创建事项失败" });
        return;
      }
      setQuickInput("");
      const outcome = res.result.outcome;
      if (outcome === "merged") {
        setBanner({
          tone: "info",
          text: `已合并到现有事项「${res.result.work.title}」`,
        });
      } else if (outcome === "created_soft_duplicate") {
        setBanner({
          tone: "warn",
          text: `已记入「${res.result.work.title}」，检测到相近事项，建议按需合并`,
        });
      } else if (outcome === "contradiction_frozen") {
        setBanner({
          tone: "warn",
          text: `检测到与「${res.result.conflictWith?.title ?? "现有方案"}」存在分歧，已加入待确认清单`,
        });
      } else {
        setBanner({
          tone: "info",
          text: `已记入新事项「${res.result.work.title}」`,
        });
      }
      await loadHostWorkData(hostId);
    } finally {
      if (mountedRef.current) setCreatingQuick(false);
    }
  };

  const handlePromoteSession = async (session: SessionItem) => {
    const hostId = effectiveHostIdRef.current;
    if (!hostId || !bridge.createWork || promotingSessionId) return;
    setPromotingSessionId(session.id);
    setBanner(null);
    try {
      const rawTitle = session.title.trim();
      const title =
        rawTitle && rawTitle !== "新会话"
          ? rawTitle
          : session.project?.trim()
            ? `${session.project.trim()} 对话事项`
            : "未命名事项";
      const res = await bridge.createWork(hostId, {
        title,
        projectKey: session.project?.trim() || null,
      });
      if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
      if (!res.ok || !res.result) {
        setBanner({ tone: "error", text: res.error ?? "转为事项失败" });
        return;
      }
      const createdWork = res.result.work;
      if (bridge.bindSessionToWork) {
        const bindRes = await bridge.bindSessionToWork(hostId, {
          action: "bind",
          sessionId: session.id,
          workId: createdWork.id,
        });
        if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
        if (!bindRes.ok) {
          setBanner({
            tone: "warn",
            text: `已创建事项「${createdWork.title}」，但关联对话失败：${bindRes.error ?? "请稍后重试"}`,
          });
          await loadHostWorkData(hostId);
          return;
        }
      }
      setBanner({
        tone: "info",
        text: `已将对话转为事项「${createdWork.title}」`,
      });
      await loadHostWorkData(hostId);
    } finally {
      if (mountedRef.current) setPromotingSessionId(null);
    }
  };

  const handleRequestFriction = useCallback(
    (
      action: "approve" | "compost" | "supersede" | "resolve_conflict",
      work: WorkRecordDto,
      card?: WorkGlassBoxCardDto,
      opts?: {
        readonly resolution?: WorkConflictResolution;
        readonly explicitChecklist?: readonly string[];
        readonly reason?: string;
      },
    ) => {
      setFrictionError(null);
      setFrictionRequest({
        action,
        work,
        card,
        ...(opts?.resolution ? { resolution: opts.resolution } : {}),
        ...(opts?.explicitChecklist
          ? { explicitChecklist: opts.explicitChecklist }
          : {}),
        ...(opts?.reason ? { reason: opts.reason } : {}),
        candidateTargets: allKnownWorks.filter(
          (w) =>
            w.id !== work.id &&
            w.status !== "composted" &&
            w.status !== "superseded",
        ),
      });
    },
    [allKnownWorks],
  );

  const handleConfirmFriction = async (result: WorkFrictionConfirmResult) => {
    const hostId = effectiveHostIdRef.current;
    if (!frictionRequest || !hostId || !bridge.performWorkAction) return;
    setFrictionBusy(true);
    setFrictionError(null);
    const res = await bridge.performWorkAction(hostId, {
      workId: frictionRequest.work.id,
      action: frictionRequest.action,
      ...(frictionRequest.toStatus ? { toStatus: frictionRequest.toStatus } : {}),
      checkedItems: result.checkedItems,
      frictionAck: {
        confirmed: true,
        checkedItems: result.checkedItems,
        ...(result.reason ? { reason: result.reason } : {}),
      },
      ...(result.reason ? { reason: result.reason } : {}),
      ...(result.cascade ? { cascade: true } : {}),
      ...(result.targetWorkId ? { targetWorkId: result.targetWorkId } : {}),
      ...(result.resolution ? { resolution: result.resolution } : {}),
    });
    if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
    setFrictionBusy(false);
    if (!res.ok) {
      setFrictionError(res.error ?? "执行确认操作失败");
      return;
    }
    setFrictionRequest(null);
    setBanner({ tone: "info", text: "已完成确认操作" });
    await loadHostWorkData(hostId);
  };

  const handleQuickWorkAction = async (req: WorkActionRequest) => {
    const hostId = effectiveHostIdRef.current;
    const workId = req.workId;
    if (!hostId || !workId || !bridge.performWorkAction) return;
    setBusyWorkId(workId);
    setBanner(null);
    try {
      const res = await bridge.performWorkAction(hostId, req);
      if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
      if (!res.ok) {
        const targetWork = worksById.get(workId);
        if (
          res.code === "INTENTIONAL_FRICTION_REQUIRED" &&
          targetWork &&
          (req.action === "approve" ||
            req.action === "compost" ||
            req.action === "supersede" ||
            req.action === "resolve_conflict")
        ) {
          handleRequestFriction(req.action, targetWork, cardsByWorkId[workId], {
            ...(req.resolution ? { resolution: req.resolution } : {}),
            explicitChecklist: res.requiredChecklist,
            reason: req.reason,
          });
          return;
        }
        setBanner({ tone: "error", text: res.error ?? "操作失败，请稍后重试" });
        return;
      }
      await loadHostWorkData(hostId);
    } finally {
      if (mountedRef.current && effectiveHostIdRef.current === hostId) {
        setBusyWorkId(null);
      }
    }
  };

  const handleLifeCheckIn = async (
    workId: WorkId,
    outcome: WorkLifeCheckInOutcome,
  ) => {
    const hostId = effectiveHostIdRef.current;
    if (!hostId || !bridge.recordWorkLifeCheckIn) return;
    setBusyWorkId(workId);
    try {
      await bridge.recordWorkLifeCheckIn(hostId, { workId, outcome });
      if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
      await loadHostWorkData(hostId);
    } finally {
      if (mountedRef.current && effectiveHostIdRef.current === hostId) {
        setBusyWorkId(null);
      }
    }
  };

  const handleMountWorkspace = async (
    workId: WorkId,
    op: "mount" | "unmount",
    opts?: { driver?: WorkWorkspaceDriverKind; rootPath?: string },
  ) => {
    const hostId = effectiveHostIdRef.current;
    if (!hostId || !bridge.mountWorkWorkspace) return;
    setBusyWorkId(workId);
    try {
      await bridge.mountWorkWorkspace(hostId, {
        workId,
        op,
        ...(opts?.driver ? { driver: opts.driver } : {}),
        ...(opts?.rootPath ? { rootPath: opts.rootPath } : {}),
      });
      if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
      await loadHostWorkData(hostId);
    } finally {
      if (mountedRef.current && effectiveHostIdRef.current === hostId) {
        setBusyWorkId(null);
      }
    }
  };

  const handleResolveWorkPending = async (
    item: BridgePendingInteractionDto,
    actionId: string,
    note: string,
  ) => {
    const hostId = effectiveHostIdRef.current;
    const workId = item.source.workId;
    if (!hostId || !workId || !bridge.performWorkAction) return;
    const targetWork = worksById.get(workId);
    const actionMeta = item.actions.find((a) => a.id === actionId);
    const card =
      item.payload.kind === "compare" || item.payload.kind === "review"
        ? item.payload.card
        : cardsByWorkId[workId];
    const isConflict = item.kind === "work_conflict";
    const resolution = isConflict
      ? resolveConflictResolutionFromActionId(actionId)
      : undefined;

    if (actionMeta?.requiresConfirmation && targetWork) {
      handleRequestFriction(
        isConflict ? "resolve_conflict" : "approve",
        targetWork,
        card,
        {
          resolution,
          explicitChecklist: actionMeta.requiredChecklist,
          reason: note,
        },
      );
      return;
    }

    const req: WorkActionRequest = isConflict
      ? {
          workId,
          action: "resolve_conflict",
          resolution: resolution ?? "supersede_peer",
          ...(item.payload.kind === "compare" && item.payload.peerWorkId
            ? { targetWorkId: item.payload.peerWorkId }
            : {}),
          ...(note ? { reason: note } : {}),
        }
      : {
          workId,
          action:
            actionId === "redirect"
              ? "redirect"
              : actionId === "defer"
                ? "defer"
                : actionId === "reopen"
                  ? "reopen"
                  : "approve",
          ...(note ? { reason: note, note } : {}),
        };

    await handleQuickWorkAction(req);
  };

  const handleResolveApproval = async (
    requestId: string,
    sessionId: string,
    decision: ApprovalDecision,
    note?: string,
  ) => {
    const hostId = effectiveHostIdRef.current;
    const target: PendingInteractionTarget = {
      ...(sessionId ? { sessionId } : {}),
      ...(hostId ? { nodeId: hostId } : {}),
    };
    if (onResolvePermission) {
      await onResolvePermission(requestId, decision, note, target);
    } else {
      await bridge.respondApproval(requestId, decision, note, target);
    }
    if (mountedRef.current && effectiveHostIdRef.current === hostId) {
      await loadHostWorkData(hostId);
    }
  };

  const handleAnswerQuestion = async (
    requestId: string,
    sessionId: string,
    answer: string,
  ) => {
    const hostId = effectiveHostIdRef.current;
    const target: PendingInteractionTarget = {
      ...(sessionId ? { sessionId } : {}),
      ...(hostId ? { nodeId: hostId } : {}),
    };
    if (onAnswerPendingQuestion) {
      await onAnswerPendingQuestion(requestId, answer, target);
    } else {
      await bridge.respondQuestion(requestId, answer, target);
    }
    if (mountedRef.current && effectiveHostIdRef.current === hostId) {
      await loadHostWorkData(hostId);
    }
  };

  const handleRespondElicitation = async (
    requestId: string,
    sessionId: string,
    reply: ElicitationReplyPayload,
  ) => {
    const hostId = effectiveHostIdRef.current;
    const target: PendingInteractionTarget = {
      ...(sessionId ? { sessionId } : {}),
      ...(hostId ? { nodeId: hostId } : {}),
    };
    if (onRespondElicitation) {
      await onRespondElicitation(requestId, reply, target);
    } else {
      await bridge.respondElicitation?.(requestId, reply, target);
    }
    if (mountedRef.current && effectiveHostIdRef.current === hostId) {
      await loadHostWorkData(hostId);
    }
  };

  const handleProposeEvolution = async () => {
    const hostId = effectiveHostIdRef.current;
    if (!hostId || !bridge.evolveWork || evolving) return;
    setEvolving(true);
    try {
      const res = await bridge.evolveWork(hostId);
      if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
      if (!res.ok) {
        setLensError(res.error ?? "生成演进建议失败");
      } else {
        await loadLens(hostId, "evolution");
      }
    } finally {
      if (mountedRef.current && effectiveHostIdRef.current === hostId) {
        setEvolving(false);
      }
    }
  };

  const renderLedgerHeader = () => (
    <header className="work-header ledger-header" data-testid="work-ledger-header">
      <div className="work-header-left">
        <BookOpen size={15} className="work-head-icon" aria-hidden="true" />
        <h2 className="work-head-title">事项账本</h2>
        {snapshot.hosts.length > 1 && (
          <div className="work-host-switcher">
            {activeHost && !activeHost.isLocal && (
              <Server size={12} className="work-remote-icon" aria-hidden="true" />
            )}
            <select
              className="work-host-select"
              aria-label="选择主机节点"
              value={effectiveHostId}
              onChange={(e) => setSelectedHostId(e.target.value)}
              data-testid="work-host-selector"
            >
              {snapshot.hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  {h.name}
                  {h.status === "offline" ? " (离线)" : ""}
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      <div className="work-header-right">
        {!isOffline && !isUnsupported && !isHydrating && !isError && (
          <div className="segmented-mini" role="tablist" aria-label="事项账本视图">
            <button
              type="button"
              role="tab"
              aria-selected={ledgerTab === "overview"}
              className={ledgerTab === "overview" ? "active" : ""}
              onClick={() => setLedgerTab("overview")}
              data-testid="ledger-tab-overview"
            >
              <LayoutGrid size={12} aria-hidden="true" />
              <span>总览</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={ledgerTab === "graph"}
              className={ledgerTab === "graph" ? "active" : ""}
              onClick={() => setLedgerTab("graph")}
              data-testid="ledger-tab-graph"
            >
              <GitBranch size={12} aria-hidden="true" />
              <span>关系图</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={ledgerTab === "lenses"}
              className={ledgerTab === "lenses" ? "active" : ""}
              onClick={() => setLedgerTab("lenses")}
              data-testid="ledger-tab-lenses"
            >
              <span>透镜</span>
            </button>
          </div>
        )}

        {onAskMetis && (
          <button
            type="button"
            className="work-btn work-btn-sm work-btn-secondary"
            onClick={() => onAskMetis({ hostId: effectiveHostId })}
            data-testid="ledger-ask-metis-btn"
          >
            <Sparkles size={12} aria-hidden="true" />
            <span>问 Metis</span>
          </button>
        )}

        {!isOffline && !isUnsupported && (
          <button
            type="button"
            className="work-btn work-btn-sm work-btn-secondary"
            onClick={handleOpenPacks}
            data-testid="bridge-packs-trigger"
          >
            <Package size={12} aria-hidden="true" />
            <span>能力包</span>
            <span className="work-count-chip tnum">{installedPacksCount}</span>
          </button>
        )}

        <button
          type="button"
          className="work-icon-btn"
          disabled={refreshing || isOffline}
          onClick={() => void loadHostWorkData(effectiveHostId)}
          aria-label="刷新事项账本"
          title="刷新事项账本"
          data-testid="ledger-refresh-btn"
        >
          <RefreshCw size={13} className={refreshing ? "spin" : ""} />
        </button>
      </div>
    </header>
  );

  return (
    <section
      className="main-pane work-view work-ledger-view"
      data-testid="main-pane"
      data-focus-region="stream"
    >
      {selectedWorkId && !isHydrating && !isOffline && !isUnsupported && !isError ? (
        <WorkItemHomeView
          nodeId={effectiveHostId}
          workId={selectedWorkId}
          bridgeData={bridgeData}
          allWorks={allKnownWorks}
          sessions={snapshot.sessions}
          hostWorkspaces={activeHost?.workspaceEntries ?? []}
          installedPacks={installedPacks}
          onBack={() => onSelectWorkId(null)}
          onSelectWork={(id) => onSelectWorkId(id)}
          onSelectSession={onSelectSession}
          onOpenSubagent={onOpenSubagent ?? onSelectSession}
          onCreateWorkSession={
            onCreateWorkSession
              ? (work, cwd) => onCreateWorkSession(work, cwd, effectiveHostId)
              : undefined
          }
          onOpenFile={onOpenFile}
          onRequestFriction={(action, work, card) =>
            handleRequestFriction(action, work, card)
          }
          onAskMetis={
            onAskMetis
              ? (work) => onAskMetis({ work, hostId: effectiveHostId })
              : undefined
          }
          onUpdated={() => loadHostWorkData(effectiveHostId)}
        />
      ) : (
        <div className="ledger-shell" data-testid="work-ledger-view">
          {renderLedgerHeader()}

          <div className="work-scroll">
            <div className="work-container ledger-container">
              {isHydrating ? (
                <div
                  className="work-skeleton-stack"
                  data-testid="work-loading-state"
                >
                  <div className="work-skeleton-card" />
                  <div className="work-skeleton-card" />
                  <div className="work-skeleton-card short" />
                </div>
              ) : isOffline ? (
                <div className="work-state-panel" data-testid="work-offline-state">
                  <WifiOff size={22} className="work-state-icon" />
                  <div className="work-state-title">
                    节点「{activeHost?.name ?? effectiveHostId}」当前离线
                  </div>
                  <div className="work-state-desc">
                    暂时无法同步事项账本；节点恢复连接后将自动更新。
                  </div>
                  {onReconnectHost && effectiveHostId && (
                    <button
                      type="button"
                      className="work-btn work-btn-sm work-btn-primary"
                      onClick={() => onReconnectHost(effectiveHostId)}
                    >
                      <RefreshCw size={12} />
                      <span>重新连接节点</span>
                    </button>
                  )}
                </div>
              ) : isUnsupported ? (
                <div
                  className="work-state-panel"
                  data-testid="work-unsupported-state"
                >
                  <Server size={22} className="work-state-icon" />
                  <div className="work-state-title">
                    当前节点暂不支持事项账本
                  </div>
                  <div className="work-state-desc">
                    节点「{activeHost?.name ?? effectiveHostId}」尚未升级至支持事项接口的 Metis Server，升级后刷新即可启用。
                  </div>
                  {alternateOnlineHost && (
                    <button
                      type="button"
                      className="work-btn work-btn-sm work-btn-secondary"
                      onClick={() => setSelectedHostId(alternateOnlineHost.id)}
                    >
                      切换到在线节点：{alternateOnlineHost.name}
                    </button>
                  )}
                </div>
              ) : isError ? (
                <div className="work-state-panel" data-testid="work-error-state">
                  <AlertTriangle
                    size={22}
                    className="work-state-icon tone-danger"
                  />
                  <div className="work-state-title">加载事项账本失败</div>
                  <div className="work-state-desc">
                    {hostWorkState?.error ?? "节点返回异常，请稍后重试。"}
                  </div>
                  <button
                    type="button"
                    className="work-btn work-btn-sm work-btn-primary"
                    onClick={() => void loadHostWorkData(effectiveHostId)}
                  >
                    <RefreshCw size={12} />
                    <span>重试加载</span>
                  </button>
                </div>
              ) : ledgerTab === "graph" ? (
                <WorkGraphView
                  graph={hostGraph}
                  loading={graphLoading}
                  projectFilter={graphProject}
                  projects={allProjects}
                  includeTerminal={graphIncludeTerminal}
                  direction={graphDirection}
                  onChangeProject={setGraphProject}
                  onToggleTerminal={setGraphIncludeTerminal}
                  onChangeDirection={setGraphDirection}
                  onRefresh={() => void loadGraph(effectiveHostId)}
                  onSelectWork={(id) => onSelectWorkId(id)}
                />
              ) : ledgerTab === "lenses" ? (
                <div className="ledger-lenses-wrap" data-testid="work-ledger-lenses">
                  <div className="work-lens-tabs" role="tablist" aria-label="透镜类型">
                    {LENS_TABS.map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={lensKind === tab.id}
                        className={`work-lens-tab ${lensKind === tab.id ? "active" : ""}`}
                        onClick={() => setLensKind(tab.id)}
                        data-testid={`ledger-lens-tab-${tab.id}`}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>
                  <WorkLensPanel
                    kind={lensKind}
                    loading={lensLoading}
                    unsupported={lensUnsupported}
                    error={lensError}
                    view={lensView}
                    evolving={evolving}
                    onRefresh={() => void loadLens(effectiveHostId, lensKind)}
                    onSelectWork={(id) => onSelectWorkId(id)}
                    onProposeEvolution={() => void handleProposeEvolution()}
                  />
                </div>
              ) : (
                <>
                  {banner && (
                    <div
                      className={`work-notice-banner tone-${banner.tone}`}
                      role="status"
                    >
                      <span>{banner.text}</span>
                      <button
                        type="button"
                        className="work-icon-btn"
                        onClick={() => setBanner(null)}
                        aria-label="关闭提示"
                      >
                        <X size={12} />
                      </button>
                    </div>
                  )}

                  {/* Quick Capture Bar */}
                  <section
                    className="bridge-quick-capture"
                    data-testid="work-quick-capture"
                  >
                    <Plus
                      size={14}
                      className="work-quick-icon"
                      aria-hidden="true"
                    />
                    <input
                      ref={quickInputRef}
                      type="text"
                      className="work-quick-input"
                      placeholder="记一个新想法，或直接交给 Metis 拆解…"
                      value={quickInput}
                      disabled={creatingQuick}
                      onChange={(e) => setQuickInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void handleQuickCreate();
                        }
                      }}
                      data-testid="work-quick-capture-input"
                    />
                    <input
                      type="text"
                      className="work-quick-project mono"
                      placeholder="工作区（可选）"
                      aria-label="工作区标签"
                      value={quickWorkspace}
                      disabled={creatingQuick}
                      onChange={(e) => setQuickWorkspace(e.target.value)}
                    />
                    <button
                      type="button"
                      className="work-btn work-btn-sm work-btn-primary"
                      disabled={creatingQuick || !quickInput.trim()}
                      onClick={() => void handleQuickCreate()}
                      data-testid="work-quick-capture-submit"
                    >
                      {creatingQuick ? "保存中…" : "记入事项"}
                    </button>
                    {onAskMetis && (
                      <button
                        type="button"
                        className="work-btn work-btn-sm work-btn-secondary"
                        disabled={!quickInput.trim()}
                        onClick={() => {
                          const text = quickInput.trim();
                          if (!text) return;
                          setQuickInput("");
                          onAskMetis({ prompt: text, hostId: effectiveHostId });
                        }}
                        data-testid="work-quick-capture-metis"
                      >
                        <Send size={11} aria-hidden="true" />
                        <span>问 Metis</span>
                      </button>
                    )}
                  </section>

                  {/* Pending Attention Items */}
                  {visiblePending.length > 0 ? (
                    <section
                      className="bridge-section"
                      data-testid="bridge-pending-section"
                    >
                      <div className="bridge-section-head">
                        <div className="bridge-section-title-group">
                          <h3 className="bridge-section-title">待你确认</h3>
                          <span className="bridge-count-pill is-attention tnum">
                            {visiblePending.length}
                          </span>
                        </div>
                        {deferredIds.length > 0 && (
                          <button
                            type="button"
                            className="work-btn work-btn-xs work-btn-ghost"
                            onClick={() => setDeferredIds([])}
                          >
                            显示已暂缓 ({deferredIds.length})
                          </button>
                        )}
                      </div>
                      <div className="bridge-pending-list">
                        {visiblePending.map((item) => (
                          <PendingEnvelopeCard
                            key={item.id}
                            item={item}
                            busy={
                              busyWorkId !== null &&
                              item.source.workId === busyWorkId
                            }
                            onOpenWork={(id) => onSelectWorkId(id)}
                            onOpenSession={onSelectSession}
                            onOpenSubagent={onOpenSubagent ?? onSelectSession}
                            onResolveWorkAction={handleResolveWorkPending}
                            onResolveApproval={handleResolveApproval}
                            onAnswerQuestion={handleAnswerQuestion}
                            onRespondElicitation={handleRespondElicitation}
                            onOpenExternalUrl={
                              bridge.openExternalUrl
                                ? async (url) => {
                                    await bridge.openExternalUrl!(url);
                                  }
                                : undefined
                            }
                            onDefer={(entry) =>
                              setDeferredIds((prev) =>
                                prev.includes(entry.id)
                                  ? prev
                                  : [...prev, entry.id],
                              )
                            }
                            onOpenFile={onOpenFile}
                          />
                        ))}
                      </div>
                    </section>
                  ) : (
                    hasAnyWorks && (
                      <div className="bridge-all-clear-strip" data-testid="bridge-all-clear">
                        <div className="bridge-all-clear-left">
                          <CheckCircle2 size={14} aria-hidden="true" />
                          <span>当前没有阻塞或待确认项</span>
                        </div>
                        {deferredIds.length > 0 && (
                          <button
                            type="button"
                            className="work-btn work-btn-xs work-btn-ghost"
                            onClick={() => setDeferredIds([])}
                          >
                            恢复已暂缓 ({deferredIds.length})
                          </button>
                        )}
                      </div>
                    )
                  )}

                  {/* Day-1 Zero-Works Empty State + Unbound Sessions */}
                  {!hasAnyWorks &&
                    (visiblePending.length === 0 ||
                      unboundHostSessions.length > 0) && (
                      <section
                        className={`bridge-section ${
                          visiblePending.length === 0
                            ? "bridge-zero-works-panel"
                            : ""
                        }`}
                        data-testid={
                          visiblePending.length === 0
                            ? "work-empty-state"
                            : "bridge-zero-works-live"
                        }
                      >
                        {visiblePending.length === 0 && (
                          <div className="bridge-zero-works-intro">
                            <div
                              className="bridge-zero-works-icon"
                              aria-hidden="true"
                            >
                              <BookOpen size={16} />
                            </div>
                            <div className="bridge-zero-works-copy">
                              <div className="bridge-zero-works-title">
                                还没有记录中的事项
                              </div>
                              <div className="bridge-zero-works-desc">
                                在上方记下第一个想法，或唤起 Metis 帮你拆解目标并持续跟进。
                              </div>
                            </div>
                          </div>
                        )}

                      {unboundHostSessions.length > 0 && (
                        <div
                          className="bridge-unbound-sessions-block"
                          data-testid="bridge-unbound-sessions"
                        >
                          <div className="bridge-section-head">
                            <div className="bridge-section-title-group">
                              <h3 className="bridge-section-title">
                                独立对话（可转为事项追踪）
                              </h3>
                              <span className="work-count-chip tnum">
                                {unboundHostSessions.length}
                              </span>
                            </div>
                          </div>
                          <div className="bridge-unbound-sessions-list">
                            {unboundHostSessions.slice(0, 8).map((s) => (
                              <div
                                key={s.id}
                                className="bridge-unbound-session-row"
                                data-testid={`bridge-unbound-session-${s.id}`}
                              >
                                <button
                                  type="button"
                                  className="bridge-unbound-session-main"
                                  onClick={() => onSelectSession(s.id)}
                                >
                                  <span
                                    className={`bridge-session-dot is-${s.status}`}
                                    aria-hidden="true"
                                  />
                                  <span className="bridge-unbound-session-title">
                                    {s.title}
                                  </span>
                                  {s.project && (
                                    <span className="bridge-ws-chip is-compact">
                                      {s.project}
                                    </span>
                                  )}
                                </button>
                                <div className="bridge-unbound-session-actions">
                                  <button
                                    type="button"
                                    className="work-btn work-btn-xs work-btn-secondary"
                                    onClick={() => onSelectSession(s.id)}
                                  >
                                    <MessageSquare size={11} aria-hidden="true" />
                                    <span>打开对话</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="work-btn work-btn-xs work-btn-primary"
                                    disabled={Boolean(promotingSessionId)}
                                    onClick={() => void handlePromoteSession(s)}
                                  >
                                    <Plus size={11} aria-hidden="true" />
                                    <span>
                                      {promotingSessionId === s.id
                                        ? "转换中…"
                                        : "转为事项"}
                                    </span>
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                      </section>
                    )}
                  {bridgeData.connectedClusters.length > 0 && (
                    <section
                      className="bridge-section"
                      data-testid="bridge-clusters-section"
                    >
                      <div className="bridge-section-head">
                        <div className="bridge-section-title-group">
                          <h3 className="bridge-section-title">关联事项组</h3>
                          <span className="work-count-chip tnum">
                            {bridgeData.connectedClusters.length}
                          </span>
                        </div>
                      </div>
                      <div className="bridge-clusters-list">
                        {bridgeData.connectedClusters.map((cluster) => (
                          <div
                            key={cluster.id}
                            className="bridge-cluster-card"
                            data-testid="bridge-cluster-card"
                          >
                            <div className="bridge-cluster-head">
                              <div className="bridge-cluster-ws-list">
                                {cluster.workspaces.length > 0 ? (
                                  cluster.workspaces.map((ws) => (
                                    <span key={ws} className="bridge-ws-chip">
                                      {ws}
                                    </span>
                                  ))
                                ) : (
                                  <span className="bridge-ws-chip is-unmounted">
                                    跨工作区
                                  </span>
                                )}
                              </div>
                              <span className="bridge-subtask-badge tnum">
                                子项 {cluster.subtaskProgress.done}/
                                {cluster.subtaskProgress.total} 完成
                              </span>
                            </div>

                            <div className="bridge-cluster-chain">
                              {cluster.nodes.map((node, idx) => (
                                <div
                                  key={node.work.id}
                                  className="bridge-chain-step"
                                >
                                  {idx > 0 && (
                                    <span
                                      className="bridge-chain-arrow"
                                      aria-hidden="true"
                                    >
                                      →
                                    </span>
                                  )}
                                  <button
                                    type="button"
                                    className={`bridge-chain-node status-${node.work.status}`}
                                    onClick={() => onSelectWorkId(node.work.id)}
                                    data-testid={`bridge-work-node-${node.work.id}`}
                                  >
                                    <WorkStatusMark
                                      status={node.work.status}
                                      size={12}
                                      decorative
                                    />
                                    <span className="bridge-chain-node-title">
                                      {node.work.title}
                                    </span>
                                    <span className="bridge-chain-node-status">
                                      {WORK_STATUS_LABEL[node.work.status]}
                                    </span>
                                  </button>
                                </div>
                              ))}
                            </div>
                          </div>
                        ))}
                      </div>
                    </section>
                  )}

                  {/* Standalone Works */}
                  {bridgeData.standaloneWorks.length > 0 && (
                    <section
                      className="bridge-section"
                      data-testid="bridge-standalone-section"
                    >
                      <div className="bridge-section-head">
                        <div className="bridge-section-title-group">
                          <h3 className="bridge-section-title">独立事项</h3>
                          <span className="work-count-chip tnum">
                            {bridgeData.standaloneWorks.length}
                          </span>
                        </div>
                      </div>
                      <div className="bridge-standalone-list">
                        {bridgeData.standaloneWorks.map((node) => {
                          const isExpanded = expandedWorkId === node.work.id;
                          return (
                            <div
                              key={node.work.id}
                              className="ledger-work-item"
                              data-testid={`bridge-standalone-${node.work.id}`}
                            >
                              <div className="bridge-standalone-row">
                                <button
                                  type="button"
                                  className="bridge-standalone-main"
                                  onClick={() => onSelectWorkId(node.work.id)}
                                >
                                  <WorkStatusMark
                                    status={node.work.status}
                                    size={12}
                                    decorative
                                  />
                                  <span className="bridge-standalone-title">
                                    {node.work.title}
                                  </span>
                                  <span className="bridge-ws-chip is-compact">
                                    {node.workspaceLabel ?? "未绑定目录"}
                                  </span>
                                  <span
                                    className={`bridge-standalone-status status-${node.work.status}`}
                                  >
                                    {WORK_STATUS_LABEL[node.work.status]}
                                  </span>
                                  {node.subtaskProgress.total > 0 && (
                                    <span className="bridge-subtask-inline tnum">
                                      {node.subtaskProgress.done}/
                                      {node.subtaskProgress.total}
                                    </span>
                                  )}
                                </button>
                                <div className="ledger-row-actions">
                                  <button
                                    type="button"
                                    className="work-btn work-btn-xs work-btn-ghost"
                                    onClick={() =>
                                      setExpandedWorkId(
                                        isExpanded ? null : node.work.id,
                                      )
                                    }
                                    data-testid={`ledger-expand-${node.work.id}`}
                                  >
                                    {isExpanded ? "收起卡片" : "详情"}
                                  </button>
                                  {onAskMetis && (
                                    <button
                                      type="button"
                                      className="work-btn work-btn-xs work-btn-secondary"
                                      onClick={() =>
                                        onAskMetis({
                                          work: node.work,
                                          hostId: effectiveHostId,
                                        })
                                      }
                                      data-testid={`ledger-ask-${node.work.id}`}
                                    >
                                      问 Metis
                                    </button>
                                  )}
                                </div>
                              </div>
                              {isExpanded && (
                                <div className="ledger-expanded-card">
                                  <WorkGlassCard
                                    work={node.work}
                                    card={node.card}
                                    allWorks={allKnownWorks}
                                    hostWorkspaces={activeHost?.workspaceEntries ?? []}
                                    busy={busyWorkId === node.work.id}
                                    defaultExpanded
                                    onQuickAction={handleQuickWorkAction}
                                    onLifeCheckIn={handleLifeCheckIn}
                                    onRequestFriction={handleRequestFriction}
                                    onMountWorkspace={handleMountWorkspace}
                                    onInheritHeritage={async () => {}}
                                    onOpenL3={(workId, artifactId) =>
                                      setDetailDrawerTarget({ workId, artifactId })
                                    }
                                    onOpenAsk={
                                      onAskMetis
                                        ? (work, quote) =>
                                            onAskMetis({
                                              work,
                                              quote,
                                              hostId: effectiveHostId,
                                            })
                                        : undefined
                                    }
                                    onOpenFile={onOpenFile}
                                  />
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  )}

                  {/* Collapsible Recent Feed */}
                  {bridgeData.recentAutonomousFeed.length > 0 && (
                    <section
                      className="bridge-feed-section"
                      data-testid="bridge-feed-section"
                    >
                      <button
                        type="button"
                        className="bridge-feed-toggle"
                        aria-expanded={feedOpen}
                        onClick={() => setFeedOpen((v) => !v)}
                      >
                        <div className="bridge-section-title-group">
                          {feedOpen ? (
                            <ChevronDown size={13} aria-hidden="true" />
                          ) : (
                            <ChevronRight size={13} aria-hidden="true" />
                          )}
                          <h3 className="bridge-section-title">近期动态</h3>
                          <span className="work-count-chip tnum">
                            {bridgeData.recentAutonomousFeed.length}
                          </span>
                        </div>
                      </button>

                      {feedOpen && (
                        <div className="bridge-feed-list">
                          {bridgeData.recentAutonomousFeed.map((entry) => (
                            <div key={entry.id} className="bridge-feed-row">
                              <span className="bridge-feed-time mono tnum">
                                {formatBridgeClockTime(entry.ts)}
                              </span>
                              <span className="bridge-feed-summary">
                                {entry.summary}
                              </span>
                              <span className="bridge-feed-rel mono tnum">
                                {formatBridgeRelativeTime(entry.ts)}
                              </span>
                              {entry.workId && (
                                <button
                                  type="button"
                                  className="bridge-feed-jump"
                                  onClick={() => onSelectWorkId(entry.workId!)}
                                >
                                  查看
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </section>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {detailDrawerTarget && (
        <WorkL3Drawer
          nodeId={effectiveHostId}
          workId={detailDrawerTarget.workId}
          initialArtifactId={detailDrawerTarget.artifactId}
          onClose={() => setDetailDrawerTarget(null)}
          onSelectWork={(id) => {
            setDetailDrawerTarget(null);
            onSelectWorkId(id);
          }}
          onOpenAsk={
            onAskMetis
              ? (work, quote) => {
                  setDetailDrawerTarget(null);
                  onAskMetis({ work, quote, hostId: effectiveHostId });
                }
              : undefined
          }
          onOpenFile={onOpenFile}
        />
      )}

      <CapabilityPacksModal
        open={packsModalOpen}
        nodeId={effectiveHostId}
        packs={installedPacks}
        onClose={() => setPacksModalOpen(false)}
        onPacksChanged={() => {
          void loadHostWorkData(effectiveHostId);
        }}
      />

      {frictionRequest && (
        <WorkFrictionConfirm
          key={`${frictionRequest.work.id}:${frictionRequest.action}`}
          request={frictionRequest}
          busy={frictionBusy}
          error={frictionError}
          onCancel={() => {
            if (!frictionBusy) setFrictionRequest(null);
          }}
          onConfirm={(res) => void handleConfirmFriction(res)}
        />
      )}
    </section>
  );
}
