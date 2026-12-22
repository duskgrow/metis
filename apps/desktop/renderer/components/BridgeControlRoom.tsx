import { useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Compass,
  GitBranch,
  LayoutGrid,
  MessageSquare,
  Package,
  PanelRight,
  Plus,
  RefreshCw,
  Send,
  Server,
  X,
} from "lucide-react";
import type { ParsedFileReference } from "../bridge/path-utils";
import type {
  ApprovalDecision,
  BridgePendingInteractionDto,
  ConfigurableProviderInfo,
  DesktopSnapshot,
  ElicitationReplyPayload,
  HostHydrationState,
  HostNode,
  MessageItem,
  ModelCatalogEntry,
  PendingApproval,
  PendingQuestion,
  ReadingDensity,
  ScopedErrorEntry,
  SessionItem,
  WorkBridgeResponse,
  WorkId,
  WorkRecordDto,
} from "../bridge/types";
import { CoPilotDock, type CoPilotExternalPrompt } from "./CoPilotDock";
import { PendingEnvelopeCard } from "./PendingEnvelopeCard";
import type { SettingsTab } from "./SettingsModal";
import {
  BRIDGE_STATUS_LABEL,
  computeCausalGraphLayout,
  formatBridgeClockTime,
  formatBridgeRelativeTime,
  mergeBridgePendingInteractions,
} from "./bridge-view-utils";
import { formatElapsed, nextElapsedTickDelayMs } from "./turn-timer-utils";

type BridgeViewMode = "overview" | "causal";

export interface CoPilotScopeRequest {
  readonly scopeKey: string;
  readonly hostId?: string;
  readonly nonce: number;
}

export interface BridgeControlRoomProps {
  readonly snapshot: DesktopSnapshot;
  readonly nodeId: string;
  readonly host: HostNode | null;
  readonly hosts: readonly HostNode[];
  readonly bridgeData: WorkBridgeResponse;
  readonly works: readonly WorkRecordDto[];
  readonly sessions: readonly SessionItem[];
  readonly messagesBySession: Readonly<Record<string, MessageItem[]>>;
  readonly pendingApprovalsBySession: Readonly<Record<string, PendingApproval>>;
  readonly pendingQuestionsBySession: Readonly<Record<string, PendingQuestion>>;
  readonly modelCatalogByNode?: Readonly<
    Record<string, readonly ModelCatalogEntry[]>
  >;
  readonly providersByNode?: Readonly<
    Record<string, readonly ConfigurableProviderInfo[]>
  >;
  readonly hostHydrationByNode?: Readonly<Record<string, HostHydrationState>>;
  readonly effortByModel?: Readonly<Record<string, string>>;
  readonly activeProvider?: string;
  readonly scopedErrors?: readonly ScopedErrorEntry[];
  readonly isLiveMode?: boolean;
  readonly hasGlobalError?: boolean;
  readonly readingDensity?: ReadingDensity;
  readonly refreshing: boolean;
  readonly busyWorkId: WorkId | null;
  readonly banner: {
    readonly tone: "info" | "warn" | "error";
    readonly text: string;
  } | null;
  readonly onDismissBanner: () => void;
  readonly onSelectHost: (hostId: string) => void;
  readonly onRefresh: () => void;
  readonly onSelectWork: (workId: WorkId) => void;
  readonly onSelectSession?: (sessionId: string) => void;
  readonly onOpenSubagent?: (subagentId: string) => void;
  readonly onOpenPacks: () => void;
  readonly onQuickCreate: (
    title: string,
    projectKey: string | null,
  ) => Promise<void>;
  readonly onPromoteSessionToWork?: (session: SessionItem) => Promise<void>;
  readonly onResolveWorkPending: (
    item: BridgePendingInteractionDto,
    actionId: string,
    note: string,
  ) => Promise<void>;
  readonly onResolveApproval: (
    requestId: string,
    sessionId: string,
    decision: ApprovalDecision,
    note?: string,
  ) => Promise<void>;
  readonly onAnswerQuestion: (
    requestId: string,
    sessionId: string,
    answer: string,
  ) => Promise<void>;
  readonly onRespondElicitation: (
    requestId: string,
    sessionId: string,
    reply: ElicitationReplyPayload,
  ) => Promise<void>;
  readonly onOpenExternalUrl?: (url: string) => Promise<void>;
  readonly onOpenFile?: (target: ParsedFileReference) => void;
  readonly onOpenSettings?: (tab?: SettingsTab, provider?: string) => void;
  readonly onOpenModelSettings?: (provider?: string) => void;
  readonly onAbortSession?: (sessionId: string) => void;
  readonly coPilotScopeRequest?: CoPilotScopeRequest | null;
  readonly quickCaptureFocusNonce?: number;
}

export function BridgeControlRoom({
  snapshot,
  nodeId,
  host,
  hosts,
  bridgeData,
  works,
  sessions,
  messagesBySession,
  pendingApprovalsBySession,
  pendingQuestionsBySession,
  modelCatalogByNode,
  providersByNode,
  hostHydrationByNode,
  effortByModel,
  activeProvider,
  scopedErrors,
  isLiveMode,
  hasGlobalError,
  readingDensity,
  refreshing,
  busyWorkId,
  banner,
  onDismissBanner,
  onSelectHost,
  onRefresh,
  onSelectWork,
  onSelectSession,
  onOpenSubagent,
  onOpenPacks,
  onQuickCreate,
  onPromoteSessionToWork,
  onResolveWorkPending,
  onResolveApproval,
  onAnswerQuestion,
  onRespondElicitation,
  onOpenExternalUrl,
  onOpenFile,
  onOpenSettings,
  onOpenModelSettings,
  onAbortSession,
  coPilotScopeRequest = null,
  quickCaptureFocusNonce = 0,
}: BridgeControlRoomProps) {
  const [viewMode, setViewMode] = useState<BridgeViewMode>("overview");
  const [copilotOpen, setCopilotOpen] = useState<boolean>(() =>
    typeof window !== "undefined" ? window.innerWidth >= 1120 : true,
  );
  const [copilotScope, setCopilotScope] = useState<string>("global");
  const [externalPrompt, setExternalPrompt] =
    useState<CoPilotExternalPrompt | null>(null);
  const [includeArchivedGraph, setIncludeArchivedGraph] = useState(false);
  const [feedOpen, setFeedOpen] = useState(true);
  const [deferredIds, setDeferredIds] = useState<readonly string[]>([]);
  const [quickInput, setQuickInput] = useState("");
  const [quickWorkspace, setQuickWorkspace] = useState("");
  const [creatingQuick, setCreatingQuick] = useState(false);
  const [promotingSessionId, setPromotingSessionId] = useState<string | null>(
    null,
  );
  const quickInputRef = useRef<HTMLInputElement | null>(null);
  const lastScopeReqNonceRef = useRef(0);
  const lastQuickFocusNonceRef = useRef(0);
  const prevNodeIdRef = useRef(nodeId);

  // Reset host-scoped ephemeral states only when nodeId actually changes
  useEffect(() => {
    if (prevNodeIdRef.current === nodeId) return;
    prevNodeIdRef.current = nodeId;
    setDeferredIds([]);
    if (!coPilotScopeRequest || coPilotScopeRequest.hostId !== nodeId) {
      setCopilotScope("global");
    }
  }, [coPilotScopeRequest, nodeId]);

  // Honor external Co-Pilot scope requests (e.g. clicking Workspace "规划" button in Sidebar)
  useEffect(() => {
    if (!coPilotScopeRequest) return;
    if (coPilotScopeRequest.nonce <= lastScopeReqNonceRef.current) return;
    lastScopeReqNonceRef.current = coPilotScopeRequest.nonce;
    if (coPilotScopeRequest.scopeKey) {
      setCopilotScope(coPilotScopeRequest.scopeKey);
      setCopilotOpen(true);
    }
  }, [coPilotScopeRequest]);

  // Honor external quick-new-work focus requests (e.g. Sidebar '+' -> '新建事项')
  useEffect(() => {
    if (!quickCaptureFocusNonce) return;
    if (quickCaptureFocusNonce <= lastQuickFocusNonceRef.current) return;
    lastQuickFocusNonceRef.current = quickCaptureFocusNonce;
    setViewMode("overview");
    requestAnimationFrame(() => {
      quickInputRef.current?.focus();
      if (typeof quickInputRef.current?.scrollIntoView === "function") {
        quickInputRef.current.scrollIntoView({ block: "nearest" });
      }
    });
  }, [quickCaptureFocusNonce]);

  const worksById = useMemo(() => {
    const map = new Map<WorkId, WorkRecordDto>();
    for (const w of works) map.set(w.id, w);
    for (const c of bridgeData.connectedClusters) {
      for (const n of c.nodes) map.set(n.work.id, n.work);
    }
    for (const n of bridgeData.standaloneWorks) {
      map.set(n.work.id, n.work);
    }
    return map;
  }, [bridgeData.connectedClusters, bridgeData.standaloneWorks, works]);

  // Live running sessions & subagents + ticking 1s elapsed timer (strictly cleaned up on unmount)
  const hostSessions = useMemo(
    () =>
      sessions.filter(
        (s) => !s.archived && (!nodeId || s.hostId === nodeId),
      ),
    [nodeId, sessions],
  );

  const runningLiveSessions = useMemo(
    () =>
      hostSessions.filter(
        (s) => s.origin !== "subagent" && s.status === "running",
      ),
    [hostSessions],
  );
  const runningLiveSubagents = useMemo(
    () =>
      hostSessions.filter(
        (s) => s.origin === "subagent" && s.status === "running",
      ),
    [hostSessions],
  );

  const runningSessionsCount = Math.max(
    bridgeData.telemetry.runningSessions,
    runningLiveSessions.length,
  );
  const runningSubagentsCount = Math.max(
    bridgeData.telemetry.runningSubagents,
    runningLiveSubagents.length,
  );
  const hasRunningActivity =
    runningSessionsCount > 0 || runningSubagentsCount > 0;

  const [mountOriginMs] = useState<number>(() => Date.now());
  const [tickNowMs, setTickNowMs] = useState<number>(() => Date.now());

  const earliestRunningStartMs = useMemo(() => {
    let earliest = mountOriginMs;
    for (const sub of runningLiveSubagents) {
      const since = sub.subagentTiming?.active?.since;
      if (typeof since === "number" && Number.isFinite(since) && since < earliest) {
        earliest = since;
      }
    }
    return earliest;
  }, [mountOriginMs, runningLiveSubagents]);

  useEffect(() => {
    if (!hasRunningActivity) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      const now = Date.now();
      const delay = nextElapsedTickDelayMs(now, earliestRunningStartMs);
      timer = setTimeout(() => {
        if (!alive) return;
        setTickNowMs(Date.now());
        schedule();
      }, delay);
    };
    schedule();
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [earliestRunningStartMs, hasRunningActivity]);

  const runningElapsedLabel = hasRunningActivity
    ? formatElapsed(Math.max(1000, tickNowMs - earliestRunningStartMs), {
        live: true,
      })
    : "";

  // Merge server pending interactions + live session approvals/questions
  const allMergedPending = useMemo(
    () =>
      mergeBridgePendingInteractions({
        serverPending: bridgeData.pendingInteractions,
        sessions,
        pendingApprovalsBySession,
        pendingQuestionsBySession,
        sessionBindings: bridgeData.sessionBindings,
        worksById,
        hostId: nodeId,
      }),
    [
      bridgeData.pendingInteractions,
      bridgeData.sessionBindings,
      nodeId,
      pendingApprovalsBySession,
      pendingQuestionsBySession,
      sessions,
      worksById,
    ],
  );

  const visiblePending = useMemo(
    () => allMergedPending.filter((p) => !deferredIds.includes(p.id)),
    [allMergedPending, deferredIds],
  );

  const blockingCount = useMemo(
    () => visiblePending.filter((p) => p.blocking).length,
    [visiblePending],
  );

  const allWorkspaces = useMemo(() => {
    const set = new Set<string>();
    for (const c of bridgeData.connectedClusters) {
      for (const ws of c.workspaces) set.add(ws);
    }
    for (const n of bridgeData.standaloneWorks) {
      for (const ws of n.workspaces) set.add(ws);
    }
    for (const entry of host?.workspaceEntries ?? []) {
      if (entry.project.trim()) set.add(entry.project.trim());
    }
    for (const proj of host?.projects ?? []) {
      if (proj.trim()) set.add(proj.trim());
    }
    return [...set].sort();
  }, [
    bridgeData.connectedClusters,
    bridgeData.standaloneWorks,
    host?.projects,
    host?.workspaceEntries,
  ]);

  const installedPacksCount = useMemo(
    () => bridgeData.installedPacks.filter((p) => p.installed).length,
    [bridgeData.installedPacks],
  );

  const causalGraph = useMemo(
    () =>
      computeCausalGraphLayout(
        bridgeData.connectedClusters,
        bridgeData.standaloneWorks,
        works,
        snapshot.workByNode?.[nodeId]?.graph?.edges ?? [],
        includeArchivedGraph,
      ),
    [
      bridgeData.connectedClusters,
      bridgeData.standaloneWorks,
      includeArchivedGraph,
      nodeId,
      snapshot.workByNode,
      works,
    ],
  );

  const hasAnyWorks =
    bridgeData.connectedClusters.length > 0 ||
    bridgeData.standaloneWorks.length > 0;

  const coordinatorSessionIdSet = useMemo(
    () => new Set(Object.values(bridgeData.coordinatorSessions)),
    [bridgeData.coordinatorSessions],
  );

  const unboundHostSessions = useMemo(
    () =>
      hostSessions
        .filter(
          (s) =>
            s.origin !== "subagent" &&
            !s.isDraft &&
            !s.id.startsWith("draft:") &&
            !bridgeData.sessionBindings[s.id] &&
            !coordinatorSessionIdSet.has(s.id),
        )
        .sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0)),
    [bridgeData.sessionBindings, coordinatorSessionIdSet, hostSessions],
  );

  const handleQuickAddWork = async () => {
    const text = quickInput.trim();
    if (!text || creatingQuick) return;
    setCreatingQuick(true);
    try {
      await onQuickCreate(text, quickWorkspace.trim() || null);
      setQuickInput("");
    } finally {
      setCreatingQuick(false);
    }
  };

  const handlePromoteSession = async (session: SessionItem) => {
    if (!onPromoteSessionToWork || promotingSessionId) return;
    setPromotingSessionId(session.id);
    try {
      await onPromoteSessionToWork(session);
    } finally {
      setPromotingSessionId(null);
    }
  };

  const handleSendQuickToCopilot = () => {
    const text = quickInput.trim();
    if (!text) return;
    setCopilotOpen(true);
    setExternalPrompt((prev) => ({ text, seq: (prev?.seq ?? 0) + 1 }));
    setQuickInput("");
  };

  const handleDeferPending = (item: BridgePendingInteractionDto) => {
    setDeferredIds((prev) => (prev.includes(item.id) ? prev : [...prev, item.id]));
  };

  const effectiveModelCatalogByNode =
    modelCatalogByNode ?? snapshot.modelCatalogByNode;
  const effectiveProvidersByNode = providersByNode ?? snapshot.providersByNode;
  const effectiveHostHydrationByNode =
    hostHydrationByNode ?? snapshot.hostHydrationByNode;
  const models = effectiveModelCatalogByNode[nodeId] ?? [];
  const providers = effectiveProvidersByNode[nodeId] ?? [];
  const hostHydration = effectiveHostHydrationByNode?.[nodeId];
  const effectiveEffortByModel = effortByModel ?? snapshot.effortByModel;
  const effectiveActiveProvider = activeProvider ?? snapshot.activeProvider;
  const effectiveScopedErrors = scopedErrors ?? snapshot.scopedErrors;
  const effectiveIsLiveMode = isLiveMode ?? snapshot.isLiveMode;
  const effectiveHasGlobalError =
    hasGlobalError ?? Boolean(snapshot.lastError);
  const effectiveReadingDensity: ReadingDensity =
    readingDensity ?? snapshot.defaultDensity ?? "standard";

  return (
    <div className="bridge-control-room" data-testid="bridge-control-room">
      {/* 44px Control Room Header */}
      <header className="work-header bridge-header">
        <div className="work-header-left">
          <Compass size={15} className="work-head-icon" aria-hidden="true" />
          <h2 className="work-head-title">控制室</h2>

          {hosts.length > 1 && (
            <div className="work-host-switcher">
              {host && !host.isLocal && (
                <Server size={12} className="work-remote-icon" aria-hidden="true" />
              )}
              <select
                className="work-host-select"
                aria-label="选择主机节点"
                value={nodeId}
                onChange={(e) => onSelectHost(e.target.value)}
                data-testid="work-host-selector"
              >
                {hosts.map((h) => (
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
          <div className="segmented-mini" role="tablist" aria-label="控制室视图">
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "overview"}
              className={viewMode === "overview" ? "active" : ""}
              onClick={() => setViewMode("overview")}
              data-testid="bridge-tab-overview"
            >
              <LayoutGrid size={12} aria-hidden="true" />
              <span>态势总览</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "causal"}
              className={viewMode === "causal" ? "active" : ""}
              onClick={() => setViewMode("causal")}
              data-testid="bridge-tab-causal"
            >
              <GitBranch size={12} aria-hidden="true" />
              <span>因果关系</span>
            </button>
          </div>

          <button
            type="button"
            className="work-btn work-btn-sm work-btn-secondary"
            onClick={onOpenPacks}
            data-testid="bridge-packs-trigger"
          >
            <Package size={12} aria-hidden="true" />
            <span>能力包</span>
            <span className="work-count-chip tnum">{installedPacksCount}</span>
          </button>

          <button
            type="button"
            className={`work-btn work-btn-sm ${
              copilotOpen ? "work-btn-primary" : "work-btn-secondary"
            }`}
            aria-pressed={copilotOpen}
            onClick={() => setCopilotOpen((v) => !v)}
            data-testid="bridge-copilot-toggle"
          >
            <PanelRight size={12} aria-hidden="true" />
            <span>规划助手</span>
          </button>

          <button
            type="button"
            className="work-icon-btn"
            disabled={refreshing || host?.status === "offline"}
            onClick={onRefresh}
            aria-label="刷新控制室"
            title="刷新控制室"
            data-testid="bridge-refresh-btn"
          >
            <RefreshCw size={13} className={refreshing ? "spin" : ""} />
          </button>
        </div>
      </header>

      {/* Two-zone body: Primary Control Deck + Collapsible CoPilotDock */}
      <div className={`bridge-body ${copilotOpen ? "has-copilot" : ""}`}>
        <div className="work-scroll bridge-deck-scroll">
          <div className="bridge-deck-container">
            {/* Live Telemetry Strip */}
            <div
              className="bridge-telemetry-strip"
              data-testid="bridge-telemetry-strip"
            >
              <div
                className={`bridge-telemetry-cell ${
                  hasRunningActivity ? "is-working" : ""
                }`}
              >
                <span className="bridge-telemetry-label">
                  <Activity size={12} aria-hidden="true" />
                  <span>正在推进</span>
                </span>
                <div className="bridge-telemetry-val-row">
                  <span className="bridge-telemetry-val tnum">
                    {runningSessionsCount} 对话 · {runningSubagentsCount} 子代理
                  </span>
                  {hasRunningActivity && (
                    <span
                      className="bridge-telemetry-timer mono tnum"
                      data-testid="bridge-running-timer"
                    >
                      <Clock size={11} aria-hidden="true" />
                      <span>{runningElapsedLabel}</span>
                    </span>
                  )}
                </div>
              </div>

              <div
                className={`bridge-telemetry-cell ${
                  blockingCount > 0
                    ? "is-approval"
                    : visiblePending.length > 0
                      ? "is-warn"
                      : ""
                }`}
              >
                <span className="bridge-telemetry-label">需要你处理</span>
                <div className="bridge-telemetry-val-row">
                  <span className="bridge-telemetry-val tnum">
                    {visiblePending.length}
                  </span>
                  <span className="bridge-telemetry-sub tnum">
                    {blockingCount > 0
                      ? `其中 ${blockingCount} 项阻塞等待`
                      : visiblePending.length > 0
                        ? "均为异步待决"
                        : "当前无阻塞"}
                  </span>
                </div>
              </div>

              <div className="bridge-telemetry-cell">
                <span className="bridge-telemetry-label">近期自动完成</span>
                <div className="bridge-telemetry-val-row">
                  <span className="bridge-telemetry-val tnum">
                    {bridgeData.telemetry.autoCompletedRecentCount}
                  </span>
                  <span className="bridge-telemetry-sub tnum">
                    活跃空间 {Math.max(bridgeData.telemetry.activeWorkspacesCount, allWorkspaces.length)}
                  </span>
                </div>
              </div>
            </div>

            {banner && (
              <div
                className={`work-notice-banner tone-${banner.tone}`}
                role="status"
              >
                <span>{banner.text}</span>
                <button
                  type="button"
                  className="work-icon-btn"
                  onClick={onDismissBanner}
                  aria-label="关闭提示"
                >
                  <X size={12} />
                </button>
              </div>
            )}

            {/* Dynamic 需要你处理 Section */}
            <section
              className="bridge-section"
              data-testid="bridge-pending-section"
            >
              {visiblePending.length === 0 ? (
                <div
                  className="bridge-all-clear-strip"
                  data-testid="bridge-all-clear"
                >
                  <div className="bridge-all-clear-left">
                    <CheckCircle2 size={14} aria-hidden="true" />
                    <span>
                      {hasAnyWorks
                        ? "当前没有需要你处理的事项，助手正在平稳推进"
                        : "当前没有需要你处理的事项，随时可以开始新的规划或对话"}
                    </span>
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
              ) : (
                <>
                  <div className="bridge-section-head">
                    <div className="bridge-section-title-group">
                      <h3 className="bridge-section-title">需要你处理</h3>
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
                        onOpenWork={onSelectWork}
                        onOpenSession={onSelectSession}
                        onOpenSubagent={onOpenSubagent ?? onSelectSession}
                        onResolveWorkAction={onResolveWorkPending}
                        onResolveApproval={onResolveApproval}
                        onAnswerQuestion={onAnswerQuestion}
                        onRespondElicitation={onRespondElicitation}
                        onOpenExternalUrl={onOpenExternalUrl}
                        onDefer={handleDeferPending}
                        onOpenFile={onOpenFile}
                      />
                    ))}
                  </div>
                </>
              )}
            </section>

            {/* Primary View: 态势总览 vs 因果关系 */}
            {viewMode === "overview" ? (
              <>
                {/* Day-1 Zero-Works Live Onboarding + Existing Unbound Sessions */}
                {!hasAnyWorks && (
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
                          <Compass size={16} />
                        </div>
                        <div className="bridge-zero-works-copy">
                          <div className="bridge-zero-works-title">
                            还没有正在追踪的事项
                          </div>
                          <div className="bridge-zero-works-desc">
                            {unboundHostSessions.length > 0
                              ? "可以直接继续下方独立对话，或一键转为事项持续追踪；也可以在右侧规划助手中拆解目标。"
                              : "在右侧规划助手里说出想推进的目标，或在下方直接记下第一个想法——无需提前准备代码目录。"}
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
                              当前独立对话（可直接继续或转为事项）
                            </h3>
                            <span className="work-count-chip tnum">
                              {unboundHostSessions.length}
                            </span>
                          </div>
                        </div>
                        <div className="bridge-unbound-sessions-list">
                          {unboundHostSessions.slice(0, 8).map((s) => {
                            const isPromoting = promotingSessionId === s.id;
                            return (
                              <div
                                key={s.id}
                                className="bridge-unbound-session-row"
                                data-testid={`bridge-unbound-session-${s.id}`}
                              >
                                <button
                                  type="button"
                                  className="bridge-unbound-session-main"
                                  onClick={() => onSelectSession?.(s.id)}
                                  title={s.title}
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
                                  {s.updatedLabel && (
                                    <span className="bridge-unbound-session-time tnum">
                                      {s.updatedLabel}
                                    </span>
                                  )}
                                </button>
                                <div className="bridge-unbound-session-actions">
                                  <button
                                    type="button"
                                    className="work-btn work-btn-xs work-btn-secondary"
                                    onClick={() => onSelectSession?.(s.id)}
                                    data-testid={`bridge-unbound-open-${s.id}`}
                                  >
                                    <MessageSquare
                                      size={11}
                                      aria-hidden="true"
                                    />
                                    <span>进入对话</span>
                                  </button>
                                  {onPromoteSessionToWork && (
                                    <button
                                      type="button"
                                      className="work-btn work-btn-xs work-btn-primary"
                                      disabled={
                                        Boolean(promotingSessionId) ||
                                        host?.status === "offline"
                                      }
                                      onClick={() =>
                                        void handlePromoteSession(s)
                                      }
                                      data-testid={`bridge-unbound-promote-${s.id}`}
                                    >
                                      <Plus size={11} aria-hidden="true" />
                                      <span>
                                        {isPromoting ? "转换中…" : "转为事项"}
                                      </span>
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </section>
                )}

                {/* Connected Causal Clusters */}
                {bridgeData.connectedClusters.length > 0 && (
                  <section
                    className="bridge-section"
                    data-testid="bridge-clusters-section"
                  >
                    <div className="bridge-section-head">
                      <div className="bridge-section-title-group">
                        <h3 className="bridge-section-title">
                          有依赖关系的事项簇
                        </h3>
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
                                  跨空间事项
                                </span>
                              )}
                            </div>
                            <span className="bridge-subtask-badge tnum">
                              子项 {cluster.subtaskProgress.done}/
                              {cluster.subtaskProgress.total} 完成
                            </span>
                          </div>

                          {/* Dependency chain with → arrows */}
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
                                  onClick={() => onSelectWork(node.work.id)}
                                  data-testid={`bridge-work-node-${node.work.id}`}
                                >
                                  <span
                                    className={`work-status-dot status-${node.work.status}`}
                                  />
                                  <span className="bridge-chain-node-title">
                                    {node.work.title}
                                  </span>
                                  <span className="bridge-chain-node-status">
                                    {BRIDGE_STATUS_LABEL[node.work.status]}
                                  </span>
                                  {node.subtaskProgress.total > 0 && (
                                    <span className="bridge-chain-node-sub tnum">
                                      子项 {node.subtaskProgress.done}/
                                      {node.subtaskProgress.total}
                                    </span>
                                  )}
                                </button>
                              </div>
                            ))}
                          </div>

                          {/* Live clickable Session & Subagent pills */}
                          {(cluster.boundSessions.length > 0 ||
                            cluster.activeSubagents.length > 0) && (
                            <div className="bridge-cluster-live-pills">
                              {cluster.boundSessions.map((s) => (
                                <button
                                  key={s.sessionId}
                                  type="button"
                                  className={`bridge-live-pill is-${s.state}`}
                                  onClick={() =>
                                    onSelectSession?.(s.sessionId)
                                  }
                                >
                                  <MessageSquare size={11} aria-hidden="true" />
                                  <span>{s.title}</span>
                                </button>
                              ))}
                              {cluster.activeSubagents.map((sub) => (
                                <button
                                  key={sub.sessionId}
                                  type="button"
                                  className={`bridge-live-pill is-subagent is-${sub.state}`}
                                  onClick={() =>
                                    (onOpenSubagent ?? onSelectSession)?.(
                                      sub.sessionId,
                                    )
                                  }
                                >
                                  <span>↳ {sub.label}</span>
                                </button>
                              ))}
                            </div>
                          )}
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
                        <h3 className="bridge-section-title">独立推进中</h3>
                        <span className="work-count-chip tnum">
                          {bridgeData.standaloneWorks.length}
                        </span>
                      </div>
                    </div>

                    <div className="bridge-standalone-list">
                      {bridgeData.standaloneWorks.map((node) => (
                        <div
                          key={node.work.id}
                          className="bridge-standalone-row"
                          data-testid={`bridge-standalone-${node.work.id}`}
                        >
                          <button
                            type="button"
                            className="bridge-standalone-main"
                            onClick={() => onSelectWork(node.work.id)}
                          >
                            <span
                              className={`work-status-dot status-${node.work.status}`}
                            />
                            <span className="bridge-standalone-title">
                              {node.work.title}
                            </span>
                            <span className="bridge-ws-chip is-compact">
                              {node.workspaceLabel ?? "未绑定目录"}
                            </span>
                            <span className="bridge-standalone-status">
                              {BRIDGE_STATUS_LABEL[node.work.status]}
                            </span>
                            {node.subtaskProgress.total > 0 && (
                              <span className="bridge-subtask-inline tnum">
                                子项 {node.subtaskProgress.done}/
                                {node.subtaskProgress.total} 完成
                              </span>
                            )}
                          </button>

                          <div className="bridge-standalone-pills">
                            {node.boundSessions.slice(0, 2).map((s) => (
                              <button
                                key={s.sessionId}
                                type="button"
                                className={`bridge-live-pill is-${s.state}`}
                                onClick={() => onSelectSession?.(s.sessionId)}
                              >
                                <MessageSquare size={10} aria-hidden="true" />
                                <span>{s.title}</span>
                              </button>
                            ))}
                            {node.activeSubagents.slice(0, 2).map((sub) => (
                              <button
                                key={sub.sessionId}
                                type="button"
                                className={`bridge-live-pill is-subagent is-${sub.state}`}
                                onClick={() =>
                                  (onOpenSubagent ?? onSelectSession)?.(
                                    sub.sessionId,
                                  )
                                }
                              >
                                <span>↳ {sub.label}</span>
                              </button>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  </section>
                )}

                {/* Quick Capture Bar at bottom */}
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
                    placeholder="记个新想法，或直接发给规划助手…"
                    value={quickInput}
                    disabled={creatingQuick}
                    onChange={(e) => setQuickInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        void handleQuickAddWork();
                      }
                    }}
                    data-testid="work-quick-capture-input"
                  />
                  <input
                    type="text"
                    className="work-quick-project mono"
                    placeholder="空间标签（可选）"
                    aria-label="空间标签"
                    value={quickWorkspace}
                    disabled={creatingQuick}
                    onChange={(e) => setQuickWorkspace(e.target.value)}
                  />
                  <button
                    type="button"
                    className="work-btn work-btn-sm work-btn-primary"
                    disabled={creatingQuick || !quickInput.trim()}
                    onClick={() => void handleQuickAddWork()}
                    data-testid="work-quick-capture-submit"
                  >
                    {creatingQuick ? "保存中…" : "记入事项"}
                  </button>
                  <button
                    type="button"
                    className="work-btn work-btn-sm work-btn-secondary"
                    disabled={creatingQuick || !quickInput.trim()}
                    onClick={handleSendQuickToCopilot}
                    data-testid="work-quick-capture-copilot"
                  >
                    <Send size={11} aria-hidden="true" />
                    <span>发给规划助手</span>
                  </button>
                </section>
              </>
            ) : (
              /* 因果关系 View: Pure SVG Sparse Causal Graph + Standalone Side Column */
              <section
                className="bridge-causal-section"
                data-testid="bridge-causal-graph"
              >
                <div className="bridge-causal-toolbar">
                  <label className="work-toggle-check">
                    <input
                      type="checkbox"
                      checked={includeArchivedGraph}
                      onChange={(e) =>
                        setIncludeArchivedGraph(e.target.checked)
                      }
                      data-testid="bridge-causal-archived-toggle"
                    />
                    <span>显示已归档演进</span>
                  </label>

                  <div
                    className="bridge-causal-legend"
                    aria-label="连线图例"
                    data-testid="bridge-causal-legend"
                  >
                    <span className="bridge-legend-item">
                      <span className="bridge-legend-line is-solid" />
                      <span>先后依赖</span>
                    </span>
                    <span className="bridge-legend-item">
                      <span className="bridge-legend-line is-dashed" />
                      <span>替代 / 冲突</span>
                    </span>
                  </div>
                </div>

                <div className="bridge-causal-layout">
                  <div className="bridge-causal-canvas">
                    {causalGraph.nodes.length === 0 ? (
                      <div className="bridge-empty-inline">
                        当前没有存在先后依赖或替代关系的事项，所有事项均在右侧独立推进中。
                      </div>
                    ) : (
                      <svg
                        className="bridge-causal-svg"
                        viewBox={`0 0 ${causalGraph.width} ${causalGraph.height}`}
                        width={causalGraph.width}
                        height={causalGraph.height}
                        role="img"
                        aria-label="事项因果关系图"
                      >
                        <defs>
                          <marker
                            id="bridge-arrow-dep"
                            viewBox="0 0 10 10"
                            refX="8"
                            refY="5"
                            markerWidth="6"
                            markerHeight="6"
                            orient="auto-start-reverse"
                          >
                            <path
                              d="M 0 1.5 L 9 5 L 0 8.5 z"
                              className="bridge-svg-marker-dep"
                            />
                          </marker>
                          <marker
                            id="bridge-arrow-alt"
                            viewBox="0 0 10 10"
                            refX="8"
                            refY="5"
                            markerWidth="6"
                            markerHeight="6"
                            orient="auto-start-reverse"
                          >
                            <path
                              d="M 0 1.5 L 9 5 L 0 8.5 z"
                              className="bridge-svg-marker-alt"
                            />
                          </marker>
                        </defs>

                        {/* Edges: strictly 2 types (solid dependency + dashed alternative) */}
                        {causalGraph.edges.map((edge) => (
                          <path
                            key={edge.key}
                            d={edge.path}
                            className={`bridge-svg-edge is-${edge.kind}`}
                            markerEnd={
                              edge.kind === "dependency"
                                ? "url(#bridge-arrow-dep)"
                                : "url(#bridge-arrow-alt)"
                            }
                          />
                        ))}

                        {/* Clickable Work Nodes */}
                        {causalGraph.nodes.map((item) => {
                          const titleText =
                            item.node.work.title.length > 16
                              ? `${item.node.work.title.slice(0, 15)}…`
                              : item.node.work.title;
                          const subMeta = `${
                            item.node.workspaceLabel ?? "未绑定目录"
                          } · ${BRIDGE_STATUS_LABEL[item.node.work.status]}`;
                          return (
                            <g
                              key={item.node.work.id}
                              className={`bridge-svg-node status-${item.node.work.status}`}
                              transform={`translate(${item.x}, ${item.y})`}
                              role="button"
                              tabIndex={0}
                              aria-label={`打开事项：${item.node.work.title}`}
                              onClick={() => onSelectWork(item.node.work.id)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  onSelectWork(item.node.work.id);
                                }
                              }}
                            >
                              <rect
                                x="0"
                                y="0"
                                width={item.width}
                                height={item.height}
                                rx="8"
                                className="bridge-svg-node-bg"
                              />
                              <circle
                                cx="16"
                                cy="24"
                                r="4"
                                className={`bridge-svg-dot status-${item.node.work.status}`}
                              />
                              <text
                                x="28"
                                y="28"
                                className="bridge-svg-node-title"
                              >
                                {titleText}
                              </text>
                              <text
                                x="16"
                                y="52"
                                className="bridge-svg-node-meta"
                              >
                                {subMeta}
                              </text>
                            </g>
                          );
                        })}
                      </svg>
                    )}
                  </div>

                  {/* Clean Side Column for Unconnected Standalone Works */}
                  <aside
                    className="bridge-causal-side"
                    aria-label="无连线的独立事项"
                  >
                    <div className="bridge-causal-side-head">
                      <span>独立事项</span>
                      <span className="work-count-chip tnum">
                        {causalGraph.unconnected.length}
                      </span>
                    </div>
                    {causalGraph.unconnected.length === 0 ? (
                      <div className="work-muted-hint">暂无独立事项</div>
                    ) : (
                      <div className="bridge-causal-side-list">
                        {causalGraph.unconnected.map((node) => (
                          <button
                            key={node.work.id}
                            type="button"
                            className="bridge-causal-side-item"
                            onClick={() => onSelectWork(node.work.id)}
                          >
                            <span
                              className={`work-status-dot status-${node.work.status}`}
                            />
                            <div className="bridge-causal-side-main">
                              <span className="bridge-causal-side-title">
                                {node.work.title}
                              </span>
                              <span className="bridge-causal-side-sub">
                                {node.workspaceLabel ?? "未绑定目录"} ·{" "}
                                {BRIDGE_STATUS_LABEL[node.work.status]}
                              </span>
                            </div>
                            <ArrowRight size={12} aria-hidden="true" />
                          </button>
                        ))}
                      </div>
                    )}
                  </aside>
                </div>
              </section>
            )}

            {/* Collapsible 近期自动进展 Live Feed */}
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
                  <h3 className="bridge-section-title">近期自动进展</h3>
                  <span className="work-count-chip tnum">
                    {bridgeData.recentAutonomousFeed.length}
                  </span>
                </div>
              </button>

              {feedOpen && (
                <div className="bridge-feed-list">
                  {bridgeData.recentAutonomousFeed.length === 0 ? (
                    <div className="work-muted-hint">
                      近期暂无新的后台自动进展
                    </div>
                  ) : (
                    bridgeData.recentAutonomousFeed.map((entry) => (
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
                            onClick={() => onSelectWork(entry.workId!)}
                          >
                            查看
                          </button>
                        )}
                      </div>
                    ))
                  )}
                </div>
              )}
            </section>
          </div>
        </div>

        {/* Right Side CoPilotDock */}
        {copilotOpen && (
          <CoPilotDock
            nodeId={nodeId}
            hostName={host?.name ?? nodeId}
            isRemoteHost={Boolean(host && !host.isLocal)}
            hostOffline={host?.status === "offline"}
            hostOnline={host?.status === "online"}
            isLiveMode={effectiveIsLiveMode}
            hostHydration={hostHydration}
            hasGlobalError={effectiveHasGlobalError}
            readingDensity={effectiveReadingDensity}
            activeProvider={effectiveActiveProvider}
            scopedErrors={effectiveScopedErrors}
            workspaces={allWorkspaces}
            hostWorkspaces={host?.workspaceEntries ?? []}
            coordinatorSessions={bridgeData.coordinatorSessions}
            sessions={hostSessions}
            messagesBySession={messagesBySession}
            queuedMessagesBySession={snapshot.queuedMessagesBySession}
            commandsBySessionKey={snapshot.commandsBySessionKey}
            models={models}
            providers={providers}
            effortByModel={effectiveEffortByModel}
            pendingCount={visiblePending.length}
            clusterCount={bridgeData.connectedClusters.length}
            standaloneCount={bridgeData.standaloneWorks.length}
            scopeKey={copilotScope}
            externalPrompt={externalPrompt}
            onChangeScopeKey={setCopilotScope}
            onClose={() => setCopilotOpen(false)}
            onOpenSession={onSelectSession}
            onOpenFile={onOpenFile}
            onOpenSettings={onOpenSettings}
            onOpenModelSettings={onOpenModelSettings}
            onAbortSession={onAbortSession}
            onCoordinatorUpdated={onRefresh}
          />
        )}
      </div>
    </div>
  );
}
