import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Briefcase,
  GitBranch,
  LayoutGrid,
  Plus,
  RefreshCw,
  Search,
  Server,
  ShieldCheck,
  Sparkles,
  WifiOff,
  X,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import type { ParsedFileReference } from "../bridge/path-utils";
import type {
  DesktopSnapshot,
  WorkActionRequest,
  WorkArtifactId,
  WorkAskQuoteContextDto,
  WorkCadence,
  WorkConflictResolution,
  WorkGlassBoxCardDto,
  WorkId,
  WorkLensKind,
  WorkLensView,
  WorkLifeCheckInOutcome,
  WorkMemoryHitDto,
  WorkRecordDto,
  WorkWorkspaceDriverKind,
} from "../bridge/types";
import {
  WorkFrictionConfirm,
  type WorkFrictionConfirmResult,
  type WorkFrictionPayload,
} from "./WorkFrictionConfirm";
import { WorkGlassCard } from "./WorkGlassCard";
import { WorkGraphView } from "./WorkGraphView";
import { WorkL3Drawer } from "./WorkL3Drawer";
import { WorkLensPanel } from "./WorkLensPanel";
import { WorkQaDrawer } from "./WorkQaDrawer";
import type { SettingsTab } from "./SettingsModal";
import {
  WORK_LENS_TABS,
  computeDigestCounters,
  filterWorksByLens,
  formatEvolutionResultBanner,
  resolveActiveLensKind,
  type WorkLensFilter,
} from "./work-view-utils";

export interface WorkViewProps {
  snapshot: DesktopSnapshot;
  onOpenFile?: (target: ParsedFileReference) => void;
  onOpenSettings?: (tab?: SettingsTab) => void;
  onReconnectHost?: (hostId: string) => void;
}

type WorkSubView = "cards" | "graph";

interface WorkBannerNotice {
  readonly tone: "info" | "warn" | "error";
  readonly text: string;
}

export function WorkView({
  snapshot,
  onOpenFile,
  onOpenSettings,
  onReconnectHost,
}: WorkViewProps) {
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

  const [selectedHostId, setSelectedHostId] = useState<string>(defaultHostId);
  const [subView, setSubView] = useState<WorkSubView>("cards");
  const [lens, setLens] = useState<WorkLensFilter>("all");
  const [searchQuery, setSearchQuery] = useState("");
  const [recallHits, setRecallHits] = useState<readonly WorkMemoryHitDto[]>([]);
  const [recallLoading, setRecallLoading] = useState(false);

  // Quick capture bar ("随口提一个想法…")
  const [quickTitle, setQuickTitle] = useState("");
  const [quickCadence, setQuickCadence] = useState<WorkCadence>("once");
  const [quickProject, setQuickProject] = useState("");
  const [creating, setCreating] = useState(false);

  // Graph controls
  const [graphProject, setGraphProject] = useState("");
  const [graphIncludeTerminal, setGraphIncludeTerminal] = useState(false);
  const [graphDirection, setGraphDirection] = useState<"LR" | "TD">("LR");
  const [graphLoading, setGraphLoading] = useState(false);

  // Action & Drawer states
  const [busyWorkId, setBusyWorkId] = useState<WorkId | null>(null);
  const [hygieneBusy, setHygieneBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [banner, setBanner] = useState<WorkBannerNotice | null>(null);
  const [l3Target, setL3Target] = useState<{
    workId: WorkId;
    artifactId?: WorkArtifactId;
  } | null>(null);
  const [qaTarget, setQaTarget] = useState<{
    work: WorkRecordDto;
    quote?: WorkAskQuoteContextDto;
  } | null>(null);
  const [frictionRequest, setFrictionRequest] =
    useState<WorkFrictionPayload | null>(null);
  const [frictionError, setFrictionError] = useState<string | null>(null);
  const [frictionBusy, setFrictionBusy] = useState(false);

  // Context-triggered Lens strip state (fetched ONLY on Learning / Life / Evolution tabs)
  const [lensView, setLensView] = useState<WorkLensView | null>(null);
  const [lensLoading, setLensLoading] = useState(false);
  const [lensUnsupported, setLensUnsupported] = useState(false);
  const [lensError, setLensError] = useState<string | null>(null);
  const [evolving, setEvolving] = useState(false);
  const [focusedWork, setFocusedWork] = useState<{
    readonly workId: WorkId;
    readonly seq: number;
  } | null>(null);

  const recallTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);
  const digestReqSeqRef = useRef(0);
  const graphReqSeqRef = useRef(0);
  const lensReqSeqRef = useRef(0);
  const checkinReqSeqRef = useRef(0);
  const evolveReqSeqRef = useRef(0);
  const offlineRecoveryKeyRef = useRef<string | null>(null);

  const effectiveHostId =
    selectedHostId && snapshot.hosts.some((h) => h.id === selectedHostId)
      ? selectedHostId
      : defaultHostId;

  const effectiveHostIdRef = useRef<string>(effectiveHostId);
  effectiveHostIdRef.current = effectiveHostId;
  const prevEffectiveHostIdRef = useRef<string>(effectiveHostId);

  const activeLensKind = resolveActiveLensKind(lens);
  const activeLensKindRef = useRef<WorkLensKind | null>(activeLensKind);
  activeLensKindRef.current = activeLensKind;
  const subViewRef = useRef<WorkSubView>(subView);
  subViewRef.current = subView;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const activeHost = useMemo(
    () => snapshot.hosts.find((h) => h.id === effectiveHostId) ?? null,
    [effectiveHostId, snapshot.hosts],
  );

  const hostWorkState = effectiveHostId
    ? snapshot.workByNode?.[effectiveHostId]
    : undefined;

  const works = hostWorkState?.works ?? [];
  const cardsByWorkId = hostWorkState?.cardsByWorkId ?? {};
  const digest = hostWorkState?.digest;
  const graph = hostWorkState?.graph;

  const counters = useMemo(
    () => computeDigestCounters(digest, works, cardsByWorkId),
    [cardsByWorkId, digest, works],
  );

  const projectKeys = useMemo(() => {
    const set = new Set<string>();
    for (const w of works) {
      if (w.projectKey) set.add(w.projectKey);
    }
    return [...set].sort();
  }, [works]);

  const filteredWorks = useMemo(
    () => filterWorksByLens(works, cardsByWorkId, lens, searchQuery),
    [cardsByWorkId, lens, searchQuery, works],
  );

  const loadDigestForHost = useCallback(
    async (hostId: string) => {
      if (!hostId || !bridge.loadWorkDigest) return;
      const seq = (digestReqSeqRef.current += 1);
      setRefreshing(true);
      try {
        await bridge.loadWorkDigest(hostId);
      } finally {
        if (
          mountedRef.current &&
          effectiveHostIdRef.current === hostId &&
          digestReqSeqRef.current === seq
        ) {
          setRefreshing(false);
        }
      }
    },
    [bridge],
  );

  const loadGraphForHost = useCallback(
    async (hostId: string) => {
      if (!hostId || !bridge.getWorkGraph) return;
      const seq = (graphReqSeqRef.current += 1);
      setGraphLoading(true);
      try {
        await bridge.getWorkGraph(hostId, {
          ...(graphProject ? { project: graphProject } : {}),
          includeTerminal: graphIncludeTerminal,
          direction: graphDirection,
        });
      } finally {
        if (
          mountedRef.current &&
          effectiveHostIdRef.current === hostId &&
          graphReqSeqRef.current === seq
        ) {
          setGraphLoading(false);
        }
      }
    },
    [bridge, graphDirection, graphIncludeTerminal, graphProject],
  );

  const loadLensForHost = useCallback(
    async (hostId: string, kind: WorkLensKind) => {
      if (!hostId || !bridge.getWorkLens) {
        if (
          mountedRef.current &&
          effectiveHostIdRef.current === hostId &&
          activeLensKindRef.current === kind
        ) {
          setLensView(null);
          setLensUnsupported(true);
          setLensError(null);
          setLensLoading(false);
        }
        return;
      }
      const seq = (lensReqSeqRef.current += 1);
      setLensLoading(true);
      setLensError(null);
      try {
        const res = await bridge.getWorkLens(hostId, { kind });
        if (
          !mountedRef.current ||
          effectiveHostIdRef.current !== hostId ||
          activeLensKindRef.current !== kind ||
          lensReqSeqRef.current !== seq
        ) {
          return;
        }
        if (res.ok && res.supported === false) {
          setLensView(null);
          setLensUnsupported(true);
          setLensError(null);
          return;
        }
        if (!res.ok || !res.data) {
          setLensUnsupported(false);
          setLensError(res.error ?? "加载领域透镜失败");
          return;
        }
        setLensUnsupported(false);
        setLensError(null);
        setLensView(res.data.view);
      } finally {
        if (
          mountedRef.current &&
          effectiveHostIdRef.current === hostId &&
          activeLensKindRef.current === kind &&
          lensReqSeqRef.current === seq
        ) {
          setLensLoading(false);
        }
      }
    },
    [bridge],
  );

  // Sync default host when hosts hydrate from empty
  useEffect(() => {
    if (!selectedHostId && defaultHostId) {
      setSelectedHostId(defaultHostId);
    }
  }, [defaultHostId, selectedHostId]);

  // Reset host-scoped overlays, filters, and transient spinners on host switch
  useEffect(() => {
    if (prevEffectiveHostIdRef.current === effectiveHostId) return;
    prevEffectiveHostIdRef.current = effectiveHostId;
    offlineRecoveryKeyRef.current = null;
    lensReqSeqRef.current += 1;
    checkinReqSeqRef.current += 1;
    evolveReqSeqRef.current += 1;
    setBanner(null);
    setL3Target(null);
    setQaTarget(null);
    setFrictionRequest(null);
    setFrictionError(null);
    setFrictionBusy(false);
    setGraphProject("");
    setBusyWorkId(null);
    setCreating(false);
    setHygieneBusy(false);
    setRefreshing(false);
    setGraphLoading(false);
    setLensView(null);
    setLensLoading(false);
    setLensUnsupported(false);
    setLensError(null);
    setEvolving(false);
    setFocusedWork(null);
  }, [effectiveHostId]);

  const activeHostStatus = activeHost?.status;
  const hostWorkStatus = hostWorkState?.status;

  // Auto-load Work digest on mount / host switch / host reconnect
  useEffect(() => {
    if (
      activeHostStatus !== "online" ||
      hostWorkStatus === "ready" ||
      hostWorkStatus === "unsupported"
    ) {
      offlineRecoveryKeyRef.current = null;
    }
    if (!effectiveHostId || !activeHostStatus) return;
    if (activeHostStatus === "offline") return;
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
        void loadDigestForHost(effectiveHostId);
      }
      return;
    }
    if (hostWorkStatus && hostWorkStatus !== "idle") return;
    void loadDigestForHost(effectiveHostId);
  }, [activeHostStatus, effectiveHostId, hostWorkStatus, loadDigestForHost]);

  // Load graph whenever graph tab is active or graph filters change
  useEffect(() => {
    if (subView !== "graph" || !effectiveHostId) return;
    if (activeHost?.status === "offline") return;
    if (hostWorkState?.status === "unsupported") return;
    void loadGraphForHost(effectiveHostId);
  }, [
    activeHost?.status,
    effectiveHostId,
    hostWorkState?.status,
    loadGraphForHost,
    subView,
  ]);

  // Context-triggered Lens fetch: ONLY when Learning / Life / Evolution tab is active
  useEffect(() => {
    lensReqSeqRef.current += 1;
    setFocusedWork(null);
    if (subView !== "cards" || !activeLensKind || !effectiveHostId) {
      setLensView(null);
      setLensLoading(false);
      setLensUnsupported(false);
      setLensError(null);
      return;
    }
    if (activeHostStatus === "offline" || hostWorkStatus !== "ready") {
      setLensView(null);
      setLensLoading(false);
      setLensUnsupported(false);
      setLensError(null);
      return;
    }
    setLensView(null);
    setLensUnsupported(false);
    setLensError(null);
    void loadLensForHost(effectiveHostId, activeLensKind);
  }, [
    activeHostStatus,
    activeLensKind,
    effectiveHostId,
    hostWorkStatus,
    loadLensForHost,
    subView,
  ]);

  // Instant keyword recall via GET /api/metis/work/recall (2-char Chinese safe!)
  useEffect(() => {
    if (recallTimerRef.current !== null) {
      window.clearTimeout(recallTimerRef.current);
      recallTimerRef.current = null;
    }
    const q = searchQuery.trim();
    if (q.length < 2 || !effectiveHostId || !bridge.recallWorks) {
      setRecallHits([]);
      setRecallLoading(false);
      return;
    }
    if (hostWorkState?.status !== "ready") return;
    let active = true;
    setRecallLoading(true);
    recallTimerRef.current = window.setTimeout(() => {
      void bridge
        .recallWorks!(effectiveHostId, { q, limit: 6, includeWorks: false })
        .then((res) => {
          if (!active) return;
          setRecallLoading(false);
          if (res.ok && res.data) {
            setRecallHits(res.data.hits);
          } else {
            setRecallHits([]);
          }
        });
    }, 180);
    return () => {
      active = false;
      if (recallTimerRef.current !== null) {
        window.clearTimeout(recallTimerRef.current);
      }
    };
  }, [bridge, effectiveHostId, hostWorkState?.status, searchQuery]);

  const handleQuickCreate = async () => {
    const hostId = effectiveHostId;
    const title = quickTitle.trim();
    if (!title || creating || !hostId || !bridge.createWork) return;
    setCreating(true);
    setBanner(null);
    const res = await bridge.createWork(hostId, {
      title,
      cadence: quickCadence,
      projectKey: quickProject.trim() || null,
    });
    if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
    setCreating(false);
    if (!res.ok || !res.result) {
      setBanner({ tone: "error", text: res.error ?? "创建 Work 失败" });
      return;
    }
    setQuickTitle("");
    const outcome = res.result.outcome;
    if (outcome === "merged") {
      setBanner({
        tone: "info",
        text: `入库查重命中：已自动归并到现有 Work「${res.result.work.title}」`,
      });
    } else if (outcome === "created_soft_duplicate") {
      setBanner({
        tone: "warn",
        text: `已创建，但检测到相似 Work（${res.result.duplicateOf ?? ""}），建议合并避免重复`,
      });
    } else if (outcome === "contradiction_frozen") {
      setBanner({
        tone: "warn",
        text: `检测到与现有方案「${res.result.conflictWith?.title ?? ""}」存在矛盾，已冻结为 L3 冲突卡片等待裁决`,
      });
    } else {
      setBanner({
        tone: "info",
        text: `已记入「${res.result.work.title}」（零工作区即时创建）`,
      });
    }
    await loadDigestForHost(hostId);
    if (
      mountedRef.current &&
      effectiveHostIdRef.current === hostId &&
      subViewRef.current === "cards" &&
      activeLensKindRef.current !== null
    ) {
      void loadLensForHost(hostId, activeLensKindRef.current);
    }
  };

  const handleQuickAction = useCallback(
    async (req: WorkActionRequest) => {
      const hostId = effectiveHostId;
      if (!hostId || !bridge.performWorkAction) return;
      const targetId = req.workId ?? req.id;
      if (targetId) setBusyWorkId(targetId);
      setBanner(null);
      try {
        const res = await bridge.performWorkAction(hostId, req);
        if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
        if (!res.ok) {
          if (res.code === "INTENTIONAL_FRICTION_REQUIRED" && targetId) {
            const targetWork = works.find((w) => w.id === targetId);
            if (targetWork) {
              const targetCard = cardsByWorkId[targetId];
              const isConflictCard = targetCard?.kind === "conflict";
              setFrictionRequest({
                action: isConflictCard ? "resolve_conflict" : req.action,
                work: targetWork,
                card: targetCard,
                ...(req.toStatus ? { toStatus: req.toStatus } : {}),
                ...(isConflictCard
                  ? { resolution: req.resolution ?? "supersede_peer" }
                  : req.resolution
                    ? { resolution: req.resolution }
                    : {}),
                ...(req.targetWorkId ? { targetWorkId: req.targetWorkId } : {}),
                ...(req.reason ? { reason: req.reason } : {}),
                explicitChecklist: res.requiredChecklist,
                candidateTargets: works.filter(
                  (w) =>
                    w.id !== targetId &&
                    w.status !== "composted" &&
                    w.status !== "superseded",
                ),
              });
              setFrictionError(null);
              return;
            }
          }
          setBanner({ tone: "error", text: res.error ?? "操作执行失败" });
          return;
        }
        await loadDigestForHost(hostId);
        if (
          mountedRef.current &&
          effectiveHostIdRef.current === hostId &&
          activeLensKindRef.current
        ) {
          await loadLensForHost(hostId, activeLensKindRef.current);
        }
      } finally {
        if (mountedRef.current && effectiveHostIdRef.current === hostId) {
          setBusyWorkId(null);
        }
      }
    },
    [bridge, cardsByWorkId, effectiveHostId, loadDigestForHost, loadLensForHost, works],
  );

  const handleLifeCheckIn = useCallback(
    async (workId: WorkId, outcome: WorkLifeCheckInOutcome) => {
      const hostId = effectiveHostId;
      if (!hostId || !bridge.recordWorkLifeCheckIn) return;
      const seq = (checkinReqSeqRef.current += 1);
      setBusyWorkId(workId);
      setBanner(null);
      try {
        const res = await bridge.recordWorkLifeCheckIn(hostId, {
          workId,
          outcome,
        });
        if (
          !mountedRef.current ||
          effectiveHostIdRef.current !== hostId ||
          checkinReqSeqRef.current !== seq
        ) {
          return;
        }
        if (!res.ok || !res.result) {
          setBanner({ tone: "error", text: res.error ?? "记录节律打卡失败" });
          return;
        }
        const { currentStreak, bestStreak } = res.result;
        setBanner({
          tone: "info",
          text:
            outcome === "completed"
              ? `打卡完成：连续 ${currentStreak} 次（历史最佳 ${bestStreak} 次）`
              : `已温和跳过（零逾期债，历史最佳 ${bestStreak} 次已保留）`,
        });
        await loadDigestForHost(hostId);
        if (
          mountedRef.current &&
          effectiveHostIdRef.current === hostId &&
          activeLensKindRef.current === "life"
        ) {
          await loadLensForHost(hostId, "life");
        }
      } finally {
        if (
          mountedRef.current &&
          effectiveHostIdRef.current === hostId &&
          checkinReqSeqRef.current === seq
        ) {
          setBusyWorkId(null);
        }
      }
    },
    [bridge, effectiveHostId, loadDigestForHost, loadLensForHost],
  );

  const handleProposeEvolution = useCallback(async () => {
    const hostId = effectiveHostId;
    if (!hostId || !bridge.evolveWork || evolving) return;
    const seq = (evolveReqSeqRef.current += 1);
    setEvolving(true);
    setBanner(null);
    try {
      const res = await bridge.evolveWork(hostId, { propose: true });
      if (
        !mountedRef.current ||
        effectiveHostIdRef.current !== hostId ||
        evolveReqSeqRef.current !== seq
      ) {
        return;
      }
      if (!res.ok || !res.result) {
        setBanner({ tone: "error", text: res.error ?? "生成改进项失败" });
        return;
      }
      setBanner({
        tone: "info",
        text: formatEvolutionResultBanner(
          res.result.createdWorks.length,
          res.result.skippedPatterns.length,
        ),
      });
      if (activeLensKindRef.current === "evolution") {
        lensReqSeqRef.current += 1;
        setLensView(res.result.view);
        setLensUnsupported(false);
        setLensError(null);
        setLensLoading(false);
      }
      await loadDigestForHost(hostId);
    } finally {
      if (
        mountedRef.current &&
        effectiveHostIdRef.current === hostId &&
        evolveReqSeqRef.current === seq
      ) {
        setEvolving(false);
      }
    }
  }, [bridge, effectiveHostId, evolving, loadDigestForHost]);

  const handleFocusLensWork = useCallback(
    (workId: WorkId) => {
      if (
        searchQuery.trim().length > 0 &&
        !filteredWorks.some((w) => w.id === workId)
      ) {
        if (recallTimerRef.current !== null) {
          window.clearTimeout(recallTimerRef.current);
          recallTimerRef.current = null;
        }
        setSearchQuery("");
        setRecallHits([]);
        setRecallLoading(false);
      }
      setFocusedWork((prev) => ({ workId, seq: (prev?.seq ?? 0) + 1 }));
    },
    [filteredWorks, searchQuery],
  );

  const selectLensTab = useCallback((nextLens: WorkLensFilter) => {
    const nextKind = resolveActiveLensKind(nextLens);
    activeLensKindRef.current = nextKind;
    lensReqSeqRef.current += 1;
    setLens(nextLens);
  }, []);

  const handleRequestFriction = useCallback(
    (
      action: "approve" | "compost" | "supersede" | "resolve_conflict",
      work: WorkRecordDto,
      card: WorkGlassBoxCardDto,
      opts?: { resolution?: WorkConflictResolution },
    ) => {
      setFrictionError(null);
      setFrictionRequest({
        action,
        work,
        card,
        ...(opts?.resolution ? { resolution: opts.resolution } : {}),
        candidateTargets: works.filter(
          (w) =>
            w.id !== work.id &&
            w.status !== "composted" &&
            w.status !== "superseded",
        ),
      });
    },
    [works],
  );

  const handleConfirmFriction = async (result: WorkFrictionConfirmResult) => {
    const hostId = effectiveHostId;
    if (!frictionRequest || !hostId || !bridge.performWorkAction) return;
    const currentSubView = subView;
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
    await loadDigestForHost(hostId);
    if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
    if (currentSubView === "graph") await loadGraphForHost(hostId);
    if (
      mountedRef.current &&
      effectiveHostIdRef.current === hostId &&
      subViewRef.current === "cards" &&
      activeLensKindRef.current !== null
    ) {
      void loadLensForHost(hostId, activeLensKindRef.current);
    }
  };

  const handleMountWorkspace = useCallback(
    async (
      workId: WorkId,
      op: "mount" | "unmount",
      opts?: { driver?: WorkWorkspaceDriverKind; rootPath?: string },
    ) => {
      const hostId = effectiveHostId;
      if (!hostId || !bridge.mountWorkWorkspace) return;
      setBusyWorkId(workId);
      setBanner(null);
      try {
        const res = await bridge.mountWorkWorkspace(hostId, {
          workId,
          op,
          ...(opts?.driver ? { driver: opts.driver } : {}),
          ...(opts?.rootPath ? { rootPath: opts.rootPath } : {}),
        });
        if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
        if (!res.ok) {
          setBanner({ tone: "error", text: res.error ?? "挂载操作失败" });
          return;
        }
        setBanner({
          tone: "info",
          text: op === "mount" ? "已挂载工作区目录（L3 可查看 Diff）" : "已卸载工作区目录",
        });
        await loadDigestForHost(hostId);
      } finally {
        if (mountedRef.current && effectiveHostIdRef.current === hostId) {
          setBusyWorkId(null);
        }
      }
    },
    [bridge, effectiveHostId, loadDigestForHost],
  );

  const handleInheritHeritage = useCallback(
    async (sourceWorkId: WorkId, targetWorkId: WorkId | "__new__") => {
      const hostId = effectiveHostId;
      if (!hostId || !bridge.performWorkAction) return;
      setBusyWorkId(sourceWorkId);
      setBanner(null);
      try {
        let destId: WorkId | null =
          targetWorkId === "__new__" ? null : targetWorkId;
        if (!destId && bridge.createWork) {
          const sourceWork = works.find((w) => w.id === sourceWorkId);
          const created = await bridge.createWork(hostId, {
            title: `延续：${sourceWork?.title ?? sourceWorkId}`,
            summary: `继承自已堆肥项目 ${sourceWorkId} 的关键教训与决策遗产`,
            projectKey: sourceWork?.projectKey ?? null,
            skipDedup: true,
          });
          if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
          if (!created.ok || !created.result) {
            setBanner({ tone: "error", text: created.error ?? "创建继承项目失败" });
            return;
          }
          destId = created.result.work.id;
        }
        if (!destId) return;
        const res = await bridge.performWorkAction(hostId, {
          workId: destId,
          action: "inherit",
          sourceWorkId,
        });
        if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
        if (!res.ok) {
          setBanner({ tone: "error", text: res.error ?? "继承遗产失败" });
          return;
        }
        setBanner({
          tone: "info",
          text: `已将 ${sourceWorkId} 的核心教训与决策遗产继承至 ${destId}`,
        });
        await loadDigestForHost(hostId);
      } finally {
        if (mountedRef.current && effectiveHostIdRef.current === hostId) {
          setBusyWorkId(null);
        }
      }
    },
    [bridge, effectiveHostId, loadDigestForHost, works],
  );

  const handleRunHygiene = async () => {
    const hostId = effectiveHostId;
    if (!hostId || !bridge.runWorkHygiene || hygieneBusy) return;
    setHygieneBusy(true);
    setBanner(null);
    const res = await bridge.runWorkHygiene(hostId);
    if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
    setHygieneBusy(false);
    if (!res.ok || !res.report) {
      setBanner({ tone: "error", text: res.error ?? "保鲜巡检失败" });
      return;
    }
    const { anchors, composted, cadences } = res.report;
    setBanner({
      tone: "info",
      text: `保鲜巡检完成：核验 ${anchors.checkedAnchorCount} 项锚点，陈旧 ${anchors.staleWorkIds.length} 项，到期堆肥 ${composted.length} 项，唤醒节律 ${cadences.reawakenedWorks.length} 项`,
    });
    await loadDigestForHost(hostId);
    if (
      mountedRef.current &&
      effectiveHostIdRef.current === hostId &&
      subViewRef.current === "cards" &&
      activeLensKindRef.current !== null
    ) {
      void loadLensForHost(hostId, activeLensKindRef.current);
    }
  };

  // Resolve 6 honest UI states
  const isHydrating =
    snapshot.bootStatus === "booting" ||
    (snapshot.hosts.length > 0 && !hostWorkState) ||
    hostWorkState?.status === "loading" ||
    (activeHost?.status === "online" &&
      hostWorkState?.status === "offline" &&
      refreshing);
  const isOffline =
    activeHost?.status === "offline" ||
    (activeHost?.status !== "online" && hostWorkState?.status === "offline");
  const isUnsupported = hostWorkState?.status === "unsupported";
  const isError = hostWorkState?.status === "error";
  const isEmpty =
    !isHydrating &&
    !isOffline &&
    !isUnsupported &&
    !isError &&
    works.length === 0;

  const alternateOnlineHost = snapshot.hosts.find(
    (h) => h.id !== effectiveHostId && h.status === "online",
  );

  return (
    <section
      className="main-pane work-view"
      data-testid="main-pane"
      data-focus-region="stream"
    >
      {/* 44px Header (matches ArchiveView rhythm) */}
      <header className="work-header">
        <div className="work-header-left">
          <Briefcase size={15} className="work-head-icon" />
          <h2 className="work-head-title">Work</h2>

          {snapshot.hosts.length > 1 && (
            <div className="work-host-switcher">
              {activeHost && !activeHost.isLocal && (
                <Server size={12} className="work-remote-icon" />
              )}
              <select
                className="work-host-select"
                aria-label="选择 Work 节点"
                value={effectiveHostId}
                onChange={(e) => {
                  const nextHostId = e.target.value;
                  effectiveHostIdRef.current = nextHostId;
                  setSelectedHostId(nextHostId);
                  setBanner(null);
                  setL3Target(null);
                  setQaTarget(null);
                  setFrictionRequest(null);
                  setFrictionError(null);
                  setFrictionBusy(false);
                  setGraphProject("");
                }}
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
          <div className="segmented-mini" role="tablist" aria-label="Work 视图切换">
            <button
              type="button"
              role="tab"
              aria-selected={subView === "cards"}
              className={subView === "cards" ? "active" : ""}
              onClick={() => setSubView("cards")}
              data-testid="work-tab-cards"
            >
              <LayoutGrid size={12} />
              <span>玻璃箱卡片</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={subView === "graph"}
              className={subView === "graph" ? "active" : ""}
              onClick={() => setSubView("graph")}
              data-testid="work-tab-graph"
            >
              <GitBranch size={12} />
              <span>跨项目图谱</span>
            </button>
          </div>

          <button
            type="button"
            className="work-btn work-btn-sm work-btn-secondary"
            disabled={hygieneBusy || isOffline || isUnsupported}
            onClick={() => void handleRunHygiene()}
            title="核验现实锚点、衰减节律与过期堆肥"
            data-testid="work-hygiene-btn"
          >
            <ShieldCheck size={13} />
            <span>{hygieneBusy ? "巡检中…" : "保鲜巡检"}</span>
          </button>

          <button
            type="button"
            className="work-icon-btn"
            disabled={refreshing || isOffline}
            onClick={() => {
              if (!effectiveHostId) return;
              void loadDigestForHost(effectiveHostId);
              if (subView === "graph") void loadGraphForHost(effectiveHostId);
              if (subView === "cards" && activeLensKind) {
                void loadLensForHost(effectiveHostId, activeLensKind);
              }
            }}
            aria-label="刷新 Work 视图"
            title="刷新"
          >
            <RefreshCw size={13} className={refreshing ? "spin" : ""} />
          </button>
        </div>
      </header>

      {/* Main single scroll surface */}
      <div className="work-scroll">
        <div className="work-container">
          {/* L1 Glance Attention Strip */}
          {!isOffline && !isUnsupported && (
            <div className="work-digest-bar" data-testid="work-digest-bar">
              <button
                type="button"
                className={`work-stat-tile ${lens === "attention" ? "active" : ""} ${
                  counters.review > 0 ? "tone-approval" : ""
                }`}
                onClick={() => {
                  setSubView("cards");
                  selectLensTab("attention");
                }}
              >
                <span className="work-stat-label">待审 Review</span>
                <span className="work-stat-value tnum">{counters.review}</span>
                {counters.backpressured && (
                  <span className="work-backpressure-tag tnum">
                    背压 {counters.pendingReviews}/{counters.maxPendingReviews}
                  </span>
                )}
              </button>

              <button
                type="button"
                className={`work-stat-tile ${lens === "ready" ? "active" : ""}`}
                onClick={() => {
                  setSubView("cards");
                  selectLensTab("ready");
                }}
              >
                <span className="work-stat-label">就绪前沿 Ready</span>
                <span className="work-stat-value tnum">{counters.ready}</span>
              </button>

              <button
                type="button"
                className="work-stat-tile"
                onClick={() => {
                  setSubView("cards");
                  selectLensTab("all");
                }}
              >
                <span className="work-stat-label">进行中 / 塑形中</span>
                <span className="work-stat-value tnum">
                  {counters.activeOrShaping}
                </span>
              </button>

              <button
                type="button"
                className={`work-stat-tile ${
                  counters.conflictOrStale > 0 ? "tone-danger" : ""
                }`}
                onClick={() => {
                  setSubView("cards");
                  selectLensTab("attention");
                }}
              >
                <span className="work-stat-label">冲突 / 过期</span>
                <span className="work-stat-value tnum">
                  {counters.conflictOrStale}
                </span>
              </button>
            </div>
          )}

          {/* Review Backpressure Calm Banner */}
          {!isOffline && !isUnsupported && counters.backpressured && (
            <div className="work-notice-banner tone-warn">
              <AlertTriangle size={13} />
              <span>
                审阅背压已触发（待审 {counters.pendingReviews}/
                {counters.maxPendingReviews}），已自动暂停上游派发；建议优先清理待审卡片或执行保鲜巡检。
              </span>
            </div>
          )}

          {/* Zero-Workspace Quick Capture Bar ("随口提一个想法…") */}
          {!isOffline && !isUnsupported && (
            <div className="work-quick-capture" data-testid="work-quick-capture">
              <Plus size={14} className="work-quick-icon" />
              <input
                type="text"
                className="work-quick-input"
                placeholder="随口提一个想法、任务或要复习的主题…（无需工作区，回车即记入）"
                value={quickTitle}
                disabled={creating || isHydrating}
                onChange={(e) => setQuickTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleQuickCreate();
                  }
                }}
                data-testid="work-quick-capture-input"
              />
              <select
                className="work-select-mini"
                aria-label="节奏类型"
                value={quickCadence}
                onChange={(e) => setQuickCadence(e.target.value as WorkCadence)}
              >
                <option value="once">一次交付</option>
                <option value="decaying">学习衰减</option>
                <option value="recurring">周期节律</option>
              </select>
              <input
                type="text"
                className="work-quick-project mono"
                placeholder="项目标签（可选）"
                aria-label="项目标签"
                value={quickProject}
                onChange={(e) => setQuickProject(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleQuickCreate();
                  }
                }}
              />
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-primary"
                disabled={creating || !quickTitle.trim()}
                onClick={() => void handleQuickCreate()}
                data-testid="work-quick-capture-submit"
              >
                {creating ? "记入中…" : "记入"}
              </button>
            </div>
          )}

          {/* Action / Intake Feedback Banner */}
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
                title="关闭提示"
              >
                <X size={12} />
              </button>
            </div>
          )}

          {/* Honest State Views */}
          {isHydrating ? (
            <div className="work-skeleton-stack" data-testid="work-loading-state">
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
                无法读取远端 Work 账本；重连恢复后将自动同步最新 Digest 与待审卡片。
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
                当前节点暂不支持 Metis Work OS
              </div>
              <div className="work-state-desc">
                节点「{activeHost?.name ?? effectiveHostId}」未提供{" "}
                <code className="mono">/api/metis/work/*</code>{" "}
                接口，请升级该节点的 Metis Server 后刷新重试。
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
              <AlertTriangle size={22} className="work-state-icon tone-danger" />
              <div className="work-state-title">加载 Work 数据失败</div>
              <div className="work-state-desc">
                {hostWorkState?.error ?? "节点返回异常，请稍后重试。"}
              </div>
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-primary"
                onClick={() => void loadDigestForHost(effectiveHostId)}
              >
                <RefreshCw size={12} />
                <span>重试加载</span>
              </button>
            </div>
          ) : subView === "graph" ? (
            <WorkGraphView
              graph={graph}
              loading={graphLoading}
              projectFilter={graphProject}
              projects={projectKeys}
              includeTerminal={graphIncludeTerminal}
              direction={graphDirection}
              onChangeProject={setGraphProject}
              onToggleTerminal={setGraphIncludeTerminal}
              onChangeDirection={setGraphDirection}
              onRefresh={() => void loadGraphForHost(effectiveHostId)}
              onSelectWork={(workId) => setL3Target({ workId })}
            />
          ) : (
            <>
              {/* Domain / Lens Filter Tabs + Instant Keyword Recall */}
              <div className="work-filter-row">
                <div
                  className="work-lens-tabs"
                  role="tablist"
                  aria-label="Work 领域与状态筛选"
                >
                  {WORK_LENS_TABS.map((t) => (
                    <button
                      key={t.id}
                      type="button"
                      role="tab"
                      aria-selected={lens === t.id}
                      className={`work-lens-tab ${lens === t.id ? "active" : ""}`}
                      onClick={() => selectLensTab(t.id)}
                      data-testid={`work-lens-${t.id}`}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>

                <div className="work-search-box">
                  <Search size={12} className="work-search-icon" />
                  <input
                    type="text"
                    className="work-search-input"
                    placeholder="检索标题、规格或记忆（支持中文 2 字召回）…"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    data-testid="work-search-input"
                  />
                  {searchQuery && (
                    <button
                      type="button"
                      className="work-icon-btn"
                      onClick={() => setSearchQuery("")}
                      aria-label="清除搜索"
                      title="清除搜索"
                    >
                      <X size={11} />
                    </button>
                  )}
                </div>
              </div>

              {/* Instant Recall Hits Strip (from GET /api/metis/work/recall) */}
              {searchQuery.trim().length >= 2 &&
                (recallLoading || recallHits.length > 0) && (
                  <div className="work-recall-strip">
                    <div className="work-recall-strip-head">
                      <Sparkles size={11} />
                      <span>
                        {recallLoading
                          ? "正在召回相关制品记忆…"
                          : `记忆召回命中 ${recallHits.length} 条制品`}
                      </span>
                    </div>
                    {!recallLoading && recallHits.length > 0 && (
                      <div className="work-recall-chips">
                        {recallHits.map((hit) => (
                          <button
                            key={`${hit.source}-${hit.id}`}
                            type="button"
                            className="work-recall-chip"
                            onClick={() =>
                              setL3Target({
                                workId: hit.workId,
                                ...(hit.source === "artifact"
                                  ? { artifactId: hit.id as WorkArtifactId }
                                  : {}),
                              })
                            }
                          >
                            <span className="work-recall-chip-title">
                              {hit.title}
                            </span>
                            <span className="work-recall-chip-snippet">
                              {hit.snippet}
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}

              {/* Context-Triggered Userland Lens Strip (ZERO clutter on default '全部' view) */}
              {activeLensKind && (
                <WorkLensPanel
                  kind={activeLensKind}
                  loading={lensLoading}
                  unsupported={lensUnsupported}
                  error={lensError}
                  view={lensView}
                  evolving={evolving}
                  onRefresh={() => {
                    if (effectiveHostId && activeLensKind) {
                      void loadLensForHost(effectiveHostId, activeLensKind);
                    }
                  }}
                  onSelectWork={handleFocusLensWork}
                  onProposeEvolution={
                    activeLensKind === "evolution"
                      ? () => void handleProposeEvolution()
                      : undefined
                  }
                />
              )}

              {/* Empty or Filtered Cards */}
              {isEmpty ? (
                <div className="work-state-panel" data-testid="work-empty-state">
                  <Briefcase size={22} className="work-state-icon" />
                  <div className="work-state-title">
                    还没有任何 Work，随口记下第一个想法吧
                  </div>
                  <div className="work-state-desc">
                    无需提前建仓库或填表单——在上方输入框键入一句话即可开始塑形，也支持终端{" "}
                    <code className="mono">metis work add</code> 同步写入。
                  </div>
                </div>
              ) : filteredWorks.length === 0 ? (
                <div className="work-state-panel compact">
                  <div className="work-state-title">
                    {lens === "evolution" && !searchQuery
                      ? "当前暂无在研自演化改进项，可点击上方按钮从摩擦聚簇一键生成"
                      : "当前筛选条件下暂无匹配项"}
                  </div>
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-secondary"
                    onClick={() => {
                      selectLensTab("all");
                      setSearchQuery("");
                    }}
                  >
                    重置筛选条件
                  </button>
                </div>
              ) : (
                <div className="work-cards-list">
                  {filteredWorks.map((work) => {
                    const fallbackCard: WorkGlassBoxCardDto = {
                      cardId: `crd_${work.id}`,
                      workId: work.id,
                      kind: work.status === "review" ? "review" : "decision",
                      attentionLevel: work.status === "review" ? "L2" : "L1",
                      createdAt: work.updatedAt,
                      l1: {
                        badge: work.status,
                        title: work.title,
                        deltaLine: work.summary,
                        risk: "low",
                        reversible: true,
                        intentionalFriction: false,
                        confidence: 0.85,
                        actions: [],
                      },
                      l2: {
                        rationale: work.livingSpec,
                        rejectedOptions: [],
                        semanticDiffChunks: [],
                        testProofs: [],
                        seamfulBlindspots: [],
                      },
                      l3: {
                        artifactRefs: [],
                        runIds: [],
                        eventSeqRange: [0, 0],
                      },
                    };
                    const card = cardsByWorkId[work.id] ?? fallbackCard;
                    return (
                      <WorkGlassCard
                        key={work.id}
                        work={work}
                        card={card}
                        allWorks={works}
                        hostWorkspaces={activeHost?.workspaceEntries ?? []}
                        busy={busyWorkId === work.id}
                        focusExpandSeq={
                          focusedWork?.workId === work.id
                            ? focusedWork.seq
                            : undefined
                        }
                        showLifeActions={lens === "recurring"}
                        onQuickAction={handleQuickAction}
                        onLifeCheckIn={handleLifeCheckIn}
                        onRequestFriction={handleRequestFriction}
                        onMountWorkspace={handleMountWorkspace}
                        onInheritHeritage={handleInheritHeritage}
                        onOpenL3={(workId, artifactId) =>
                          setL3Target({ workId, artifactId })
                        }
                        onOpenAsk={(w, quote) => setQaTarget({ work: w, quote })}
                        onOpenFile={onOpenFile}
                      />
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {/* L3 Raw Truth Slide-Over Drawer */}
      {l3Target && effectiveHostId && (
        <WorkL3Drawer
          nodeId={effectiveHostId}
          workId={l3Target.workId}
          initialArtifactId={l3Target.artifactId}
          onClose={() => setL3Target(null)}
          onSelectWork={(workId) => setL3Target({ workId })}
          onOpenAsk={(w, quote) => {
            setL3Target(null);
            setQaTarget({ work: w, quote });
          }}
          onInheritHeritage={handleInheritHeritage}
          onOpenFile={onOpenFile}
        />
      )}

      {/* In-Situ Read-Only Q&A Drawer */}
      {qaTarget && effectiveHostId && (
        <WorkQaDrawer
          key={`${effectiveHostId}:${qaTarget.work.id}`}
          nodeId={effectiveHostId}
          work={qaTarget.work}
          initialQuote={qaTarget.quote ?? null}
          onClose={() => setQaTarget(null)}
          onPromoted={(msg) => {
            if (effectiveHostIdRef.current !== effectiveHostId) return;
            setBanner({ tone: "info", text: msg });
            void loadDigestForHost(effectiveHostId);
          }}
          onOpenSettings={onOpenSettings}
          onOpenFile={onOpenFile}
        />
      )}

      {/* Intentional Friction Modal */}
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
