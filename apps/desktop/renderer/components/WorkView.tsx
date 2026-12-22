import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Compass,
  Package,
  Plus,
  RefreshCw,
  Server,
  WifiOff,
  X,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import type { ParsedFileReference } from "../bridge/path-utils";
import type {
  ApprovalDecision,
  BridgePendingInteractionDto,
  DesktopSnapshot,
  ElicitationReplyPayload,
  MessageItem,
  PendingApproval,
  PendingInteractionTarget,
  PendingQuestion,
  SessionItem,
  WorkActionRequest,
  WorkConflictResolution,
  WorkGlassBoxCardDto,
  WorkId,
  WorkRecordDto,
} from "../bridge/types";
import {
  BridgeControlRoom,
  type CoPilotScopeRequest,
} from "./BridgeControlRoom";
import { CapabilityPacksModal } from "./CapabilityPacksModal";

export type { CoPilotScopeRequest };
import type { SettingsTab } from "./SettingsModal";
import {
  WorkFrictionConfirm,
  type WorkFrictionConfirmResult,
  type WorkFrictionPayload,
} from "./WorkFrictionConfirm";
import { WorkItemHomeView } from "./WorkItemHomeView";
import {
  DEFAULT_CAPABILITY_PACKS,
  buildFallbackBridgeResponse,
} from "./bridge-view-utils";

export interface WorkViewProps {
  snapshot: DesktopSnapshot;
  onOpenFile?: (target: ParsedFileReference) => void;
  onOpenSettings?: (tab?: SettingsTab, provider?: string) => void;
  onReconnectHost?: (hostId: string) => void;
  sessions?: readonly SessionItem[];
  messagesBySession?: Readonly<Record<string, MessageItem[]>>;
  pendingQuestionsBySession?: Readonly<Record<string, PendingQuestion>>;
  pendingApprovalsBySession?: Readonly<Record<string, PendingApproval>>;
  selectedWorkId?: WorkId | null;
  onSelectWorkId?: (workId: WorkId | null) => void;
  onSelectSession?: (sessionId: string) => void;
  onCreateWorkSession?: (
    work: WorkRecordDto,
    cwd?: string | null,
    hostId?: string,
  ) => Promise<void> | void;
  onOpenSubagent?: (subagentId: string) => void;
  onOpenPacks?: (hostId?: string) => void;
  onAnswerPendingQuestion?: (
    questionId: string,
    answer: string,
    target?: PendingInteractionTarget,
  ) => Promise<boolean | void> | void;
  onResolvePermission?: (
    approvalId: string,
    decision: ApprovalDecision,
    redirectNote?: string,
    target?: PendingInteractionTarget,
  ) => Promise<boolean | void> | void;
  onRespondElicitation?: (
    requestId: string,
    reply: ElicitationReplyPayload,
    target?: PendingInteractionTarget,
  ) => Promise<boolean | void> | void;
  coPilotScopeRequest?: CoPilotScopeRequest | null;
}

interface WorkBannerNotice {
  readonly tone: "info" | "warn" | "error";
  readonly text: string;
}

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

export function WorkView({
  snapshot,
  onOpenFile,
  onOpenSettings,
  onReconnectHost,
  sessions: sessionsProp,
  messagesBySession: messagesProp,
  pendingQuestionsBySession: questionsProp,
  pendingApprovalsBySession: approvalsProp,
  selectedWorkId: controlledWorkId,
  onSelectWorkId,
  onSelectSession,
  onCreateWorkSession,
  onOpenSubagent,
  onOpenPacks,
  onAnswerPendingQuestion,
  onResolvePermission,
  onRespondElicitation,
  coPilotScopeRequest = null,
}: WorkViewProps) {
  const { bridge } = useMetisBridge();

  const effectiveSessions = sessionsProp ?? snapshot.sessions;
  const effectiveMessages = messagesProp ?? snapshot.messagesBySession;
  const effectivePendingQuestions =
    questionsProp ?? snapshot.pendingQuestionsBySession;
  const effectivePendingApprovals =
    approvalsProp ?? snapshot.pendingApprovalsBySession;

  const defaultHostId = useMemo(() => {
    const activeSessionHost = snapshot.activeSessionId
      ? effectiveSessions.find((s) => s.id === snapshot.activeSessionId)?.hostId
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
    effectiveSessions,
    snapshot.activeSessionId,
    snapshot.activeWorkspace,
    snapshot.hosts,
  ]);

  const [selectedHostId, setSelectedHostId] = useState<string>(defaultHostId);
  const [internalWorkId, setInternalWorkId] = useState<WorkId | null>(null);
  const [packsModalOpen, setPacksModalOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [busyWorkId, setBusyWorkId] = useState<WorkId | null>(null);
  const [banner, setBanner] = useState<WorkBannerNotice | null>(null);
  const [emptyQuickTitle, setEmptyQuickTitle] = useState("");
  const [creatingEmpty, setCreatingEmpty] = useState(false);

  const [frictionRequest, setFrictionRequest] =
    useState<WorkFrictionPayload | null>(null);
  const [frictionError, setFrictionError] = useState<string | null>(null);
  const [frictionBusy, setFrictionBusy] = useState(false);

  const mountedRef = useRef(true);
  const loadReqSeqRef = useRef(0);
  const offlineRecoveryKeyRef = useRef<string | null>(null);
  const lastScopeHostNonceRef = useRef(0);

  const effectiveHostId =
    selectedHostId && snapshot.hosts.some((h) => h.id === selectedHostId)
      ? selectedHostId
      : defaultHostId;

  const effectiveHostIdRef = useRef<string>(effectiveHostId);
  effectiveHostIdRef.current = effectiveHostId;
  const prevHostIdRef = useRef<string>(effectiveHostId);

  const activeWorkId =
    controlledWorkId !== undefined ? controlledWorkId : internalWorkId;

  const setActiveWorkId = useCallback(
    (nextId: WorkId | null) => {
      if (onSelectWorkId) {
        onSelectWorkId(nextId);
      } else {
        setInternalWorkId(nextId);
      }
    },
    [onSelectWorkId],
  );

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
    if (
      coPilotScopeRequest &&
      coPilotScopeRequest.nonce > lastScopeHostNonceRef.current
    ) {
      lastScopeHostNonceRef.current = coPilotScopeRequest.nonce;
      if (
        coPilotScopeRequest.hostId &&
        snapshot.hosts.some((h) => h.id === coPilotScopeRequest.hostId)
      ) {
        setSelectedHostId(coPilotScopeRequest.hostId);
      }
    }
  }, [coPilotScopeRequest, snapshot.hosts]);

  useEffect(() => {
    if (prevHostIdRef.current === effectiveHostId) return;
    prevHostIdRef.current = effectiveHostId;
    offlineRecoveryKeyRef.current = null;
    loadReqSeqRef.current += 1;
    setBanner(null);
    setBusyWorkId(null);
    setRefreshing(false);
    setFrictionRequest(null);
    setFrictionError(null);
    setFrictionBusy(false);
    setPacksModalOpen(false);
    setActiveWorkId(null);
  }, [effectiveHostId, setActiveWorkId]);

  const activeHost = useMemo(
    () => snapshot.hosts.find((h) => h.id === effectiveHostId) ?? null,
    [effectiveHostId, snapshot.hosts],
  );

  const hostWorkState = effectiveHostId
    ? snapshot.workByNode?.[effectiveHostId]
    : undefined;

  const works = hostWorkState?.works ?? [];
  const cardsByWorkId = hostWorkState?.cardsByWorkId ?? {};
  const graph = hostWorkState?.graph;

  const bridgeData = useMemo(
    () =>
      hostWorkState?.bridge ??
      buildFallbackBridgeResponse({
        works,
        cardsByWorkId,
        graph,
        sessions: effectiveSessions,
        hostId: effectiveHostId,
      }),
    [
      cardsByWorkId,
      effectiveHostId,
      effectiveSessions,
      graph,
      hostWorkState?.bridge,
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

  const loadHostWorkData = useCallback(
    async (hostId: string) => {
      if (!hostId) return;
      const seq = (loadReqSeqRef.current += 1);
      setRefreshing(true);
      try {
        const tasks: Array<Promise<unknown>> = [];
        if (bridge.loadWorkBridge) {
          tasks.push(bridge.loadWorkBridge(hostId));
        }
        if (bridge.loadWorkDigest) {
          tasks.push(bridge.loadWorkDigest(hostId));
        }
        if (tasks.length > 0) {
          await Promise.allSettled(tasks);
        }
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

  const activeHostStatus = activeHost?.status;
  const hostWorkStatus = hostWorkState?.status;

  // Auto-load Work bridge & digest on mount / host switch / host reconnect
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
        void loadHostWorkData(effectiveHostId);
      } else if (
        hostWorkStatus === "ready" &&
        hostWorkState?.bridge === undefined &&
        bridge.loadWorkBridge
      ) {
        void bridge.loadWorkBridge(effectiveHostId);
      }
      return;
    }
    if (hostWorkStatus && hostWorkStatus !== "idle") return;
    void loadHostWorkData(effectiveHostId);
  }, [
    activeHostStatus,
    bridge,
    effectiveHostId,
    hostWorkState?.bridge,
    hostWorkStatus,
    loadHostWorkData,
  ]);

  const handleSelectSession = useCallback(
    (sessionId: string) => {
      if (onSelectSession) {
        onSelectSession(sessionId);
      } else {
        void bridge.selectSession(sessionId);
      }
    },
    [bridge, onSelectSession],
  );

  const handleOpenPacks = useCallback(() => {
    if (onOpenPacks) {
      onOpenPacks(effectiveHostIdRef.current);
    } else {
      setPacksModalOpen(true);
    }
  }, [onOpenPacks]);

  const handleQuickCreate = useCallback(
    async (title: string, projectKey: string | null) => {
      const hostId = effectiveHostIdRef.current;
      const clean = title.trim();
      if (!clean || !hostId || !bridge.createWork) return;
      setBanner(null);
      const res = await bridge.createWork(hostId, {
        title: clean,
        projectKey,
      });
      if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
      if (!res.ok || !res.result) {
        setBanner({ tone: "error", text: res.error ?? "创建事项失败" });
        return;
      }
      const outcome = res.result.outcome;
      if (outcome === "merged") {
        setBanner({
          tone: "info",
          text: `已自动合并到现有事项「${res.result.work.title}」`,
        });
      } else if (outcome === "created_soft_duplicate") {
        setBanner({
          tone: "warn",
          text: `已记入「${res.result.work.title}」，检测到相近事项，建议按需整理合并`,
        });
      } else if (outcome === "contradiction_frozen") {
        setBanner({
          tone: "warn",
          text: `检测到与「${res.result.conflictWith?.title ?? "现有方案"}」存在分歧，已加入上方待处理清单`,
        });
      } else {
        setBanner({
          tone: "info",
          text: `已记入新事项「${res.result.work.title}」`,
        });
      }
      await loadHostWorkData(hostId);
    },
    [bridge, loadHostWorkData],
  );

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

  const handleResolveWorkPending = useCallback(
    async (
      item: BridgePendingInteractionDto,
      actionId: string,
      note: string,
    ) => {
      const hostId = effectiveHostIdRef.current;
      const workId = item.source.workId;
      if (!hostId || !workId || !bridge.performWorkAction) return;

      const targetWork = allKnownWorks.find((w) => w.id === workId);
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

      setBusyWorkId(workId);
      setBanner(null);
      try {
        const res = await bridge.performWorkAction(hostId, req);
        if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
        if (!res.ok) {
          if (res.code === "INTENTIONAL_FRICTION_REQUIRED" && targetWork) {
            handleRequestFriction(
              isConflict ? "resolve_conflict" : "approve",
              targetWork,
              card,
              {
                resolution,
                explicitChecklist: res.requiredChecklist,
                reason: note,
              },
            );
            return;
          }
          setBanner({ tone: "error", text: res.error ?? "处理失败，请稍后重试" });
          return;
        }
        setBanner({ tone: "info", text: "已处理该事项" });
        await loadHostWorkData(hostId);
      } finally {
        if (mountedRef.current && effectiveHostIdRef.current === hostId) {
          setBusyWorkId(null);
        }
      }
    },
    [
      allKnownWorks,
      bridge,
      cardsByWorkId,
      handleRequestFriction,
      loadHostWorkData,
    ],
  );

  const handleConfirmFriction = async (result: WorkFrictionConfirmResult) => {
    const hostId = effectiveHostIdRef.current;
    if (!frictionRequest || !hostId || !bridge.performWorkAction) return;
    setFrictionBusy(true);
    setFrictionError(null);
    const res = await bridge.performWorkAction(hostId, {
      workId: frictionRequest.work.id,
      action: frictionRequest.action,
      ...(frictionRequest.toStatus
        ? { toStatus: frictionRequest.toStatus }
        : {}),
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

  const handleResolveApproval = useCallback(
    async (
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
      setBanner(null);
      if (onResolvePermission) {
        await onResolvePermission(requestId, decision, note, target);
      } else {
        await bridge.respondApproval(requestId, decision, note, target);
      }
      if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
      await loadHostWorkData(hostId);
    },
    [bridge, loadHostWorkData, onResolvePermission],
  );

  const handleAnswerQuestion = useCallback(
    async (requestId: string, sessionId: string, answer: string) => {
      const hostId = effectiveHostIdRef.current;
      const target: PendingInteractionTarget = {
        ...(sessionId ? { sessionId } : {}),
        ...(hostId ? { nodeId: hostId } : {}),
      };
      setBanner(null);
      if (onAnswerPendingQuestion) {
        await onAnswerPendingQuestion(requestId, answer, target);
      } else {
        await bridge.respondQuestion(requestId, answer, target);
      }
      if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
      await loadHostWorkData(hostId);
    },
    [bridge, loadHostWorkData, onAnswerPendingQuestion],
  );

  const handleRespondElicitation = useCallback(
    async (
      requestId: string,
      sessionId: string,
      reply: ElicitationReplyPayload,
    ) => {
      const hostId = effectiveHostIdRef.current;
      const target: PendingInteractionTarget = {
        ...(sessionId ? { sessionId } : {}),
        ...(hostId ? { nodeId: hostId } : {}),
      };
      if (!onRespondElicitation && !bridge.respondElicitation) return;
      setBanner(null);
      if (onRespondElicitation) {
        await onRespondElicitation(requestId, reply, target);
      } else {
        await bridge.respondElicitation!(requestId, reply, target);
      }
      if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
      await loadHostWorkData(hostId);
    },
    [bridge, loadHostWorkData, onRespondElicitation],
  );

  const handleOpenExternalUrl = useCallback(
    async (url: string) => {
      if (!bridge.openExternalUrl) return;
      const res = await bridge.openExternalUrl(url);
      if (!mountedRef.current) return;
      if (!res.ok) {
        setBanner({ tone: "error", text: res.error ?? "打开外部链接失败" });
      }
    },
    [bridge],
  );

  const hasLiveHostPending = useMemo(() => {
    const hostActiveSessionIds = new Set<string>();
    for (const s of effectiveSessions) {
      if (!s.archived && (!effectiveHostId || s.hostId === effectiveHostId)) {
        hostActiveSessionIds.add(s.id);
      }
    }
    for (const sid of Object.keys(effectivePendingApprovals)) {
      if (hostActiveSessionIds.has(sid)) return true;
    }
    for (const sid of Object.keys(effectivePendingQuestions)) {
      if (hostActiveSessionIds.has(sid)) return true;
    }
    return false;
  }, [
    effectiveHostId,
    effectivePendingApprovals,
    effectivePendingQuestions,
    effectiveSessions,
  ]);

  // Honest 6-state evaluation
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
    allKnownWorks.length === 0 &&
    bridgeData.pendingInteractions.length === 0 &&
    !hasLiveHostPending;

  const alternateOnlineHost = snapshot.hosts.find(
    (h) => h.id !== effectiveHostId && h.status === "online",
  );

  const installedPacks =
    bridgeData.installedPacks.length > 0
      ? bridgeData.installedPacks
      : DEFAULT_CAPABILITY_PACKS;

  const renderStateShellHeader = () => (
    <header className="work-header bridge-header">
      <div className="work-header-left">
        <Compass size={15} className="work-head-icon" aria-hidden="true" />
        <h2 className="work-head-title">控制室</h2>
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
        {!isOffline && !isUnsupported && (
          <button
            type="button"
            className="work-btn work-btn-sm work-btn-secondary"
            onClick={handleOpenPacks}
            data-testid="bridge-packs-trigger"
          >
            <Package size={12} aria-hidden="true" />
            <span>能力包</span>
          </button>
        )}
        <button
          type="button"
          className="work-icon-btn"
          disabled={refreshing || isOffline}
          onClick={() => void loadHostWorkData(effectiveHostId)}
          aria-label="刷新控制室"
          title="刷新控制室"
        >
          <RefreshCw size={13} className={refreshing ? "spin" : ""} />
        </button>
      </div>
    </header>
  );

  return (
    <section
      className="main-pane work-view"
      data-testid="main-pane"
      data-focus-region="stream"
    >
      {isHydrating ? (
        <>
          {renderStateShellHeader()}
          <div className="work-scroll">
            <div className="work-container">
              <div
                className="work-skeleton-stack"
                data-testid="work-loading-state"
              >
                <div className="work-skeleton-card" />
                <div className="work-skeleton-card" />
                <div className="work-skeleton-card short" />
              </div>
            </div>
          </div>
        </>
      ) : isOffline ? (
        <>
          {renderStateShellHeader()}
          <div className="work-scroll">
            <div className="work-container">
              <div className="work-state-panel" data-testid="work-offline-state">
                <WifiOff size={22} className="work-state-icon" />
                <div className="work-state-title">
                  节点「{activeHost?.name ?? effectiveHostId}」当前离线
                </div>
                <div className="work-state-desc">
                  暂时无法读取远端控制室状态；节点重连后将自动同步最新进展与待处理项。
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
            </div>
          </div>
        </>
      ) : isUnsupported ? (
        <>
          {renderStateShellHeader()}
          <div className="work-scroll">
            <div className="work-container">
              <div
                className="work-state-panel"
                data-testid="work-unsupported-state"
              >
                <Server size={22} className="work-state-icon" />
                <div className="work-state-title">
                  当前节点暂不支持控制室
                </div>
                <div className="work-state-desc">
                  节点「{activeHost?.name ?? effectiveHostId}」尚未升级至支持控制室接口的
                  Metis Server，请升级后刷新重试。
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
            </div>
          </div>
        </>
      ) : isError ? (
        <>
          {renderStateShellHeader()}
          <div className="work-scroll">
            <div className="work-container">
              <div className="work-state-panel" data-testid="work-error-state">
                <AlertTriangle
                  size={22}
                  className="work-state-icon tone-danger"
                />
                <div className="work-state-title">加载控制室数据失败</div>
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
            </div>
          </div>
        </>
      ) : isEmpty ? (
        <>
          {renderStateShellHeader()}
          <div className="work-scroll">
            <div className="work-container">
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

              <div className="work-state-panel" data-testid="work-empty-state">
                <Compass size={22} className="work-state-icon" />
                <div className="work-state-title">
                  还没有任何事项，先记下第一个想法吧
                </div>
                <div className="work-state-desc">
                  不需要提前准备代码仓库或填写复杂表单，记下目标即可随时补充说明、关联目录或开启对话。
                </div>
              </div>

              <div
                className="bridge-quick-capture"
                data-testid="work-quick-capture"
              >
                <Plus size={14} className="work-quick-icon" aria-hidden="true" />
                <input
                  type="text"
                  className="work-quick-input"
                  placeholder="记个新想法，回车立即开始…"
                  value={emptyQuickTitle}
                  disabled={creatingEmpty}
                  onChange={(e) => setEmptyQuickTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter" && emptyQuickTitle.trim()) {
                      e.preventDefault();
                      setCreatingEmpty(true);
                      void handleQuickCreate(emptyQuickTitle, null).finally(() => {
                        if (mountedRef.current) {
                          setCreatingEmpty(false);
                          setEmptyQuickTitle("");
                        }
                      });
                    }
                  }}
                  data-testid="work-quick-capture-input"
                />
                <button
                  type="button"
                  className="work-btn work-btn-sm work-btn-primary"
                  disabled={creatingEmpty || !emptyQuickTitle.trim()}
                  onClick={() => {
                    if (!emptyQuickTitle.trim()) return;
                    setCreatingEmpty(true);
                    void handleQuickCreate(emptyQuickTitle, null).finally(() => {
                      if (mountedRef.current) {
                        setCreatingEmpty(false);
                        setEmptyQuickTitle("");
                      }
                    });
                  }}
                  data-testid="work-quick-capture-submit"
                >
                  {creatingEmpty ? "保存中…" : "记入事项"}
                </button>
              </div>
            </div>
          </div>
        </>
      ) : activeWorkId ? (
        <WorkItemHomeView
          nodeId={effectiveHostId}
          workId={activeWorkId}
          bridgeData={bridgeData}
          allWorks={allKnownWorks}
          sessions={effectiveSessions}
          hostWorkspaces={activeHost?.workspaceEntries ?? []}
          installedPacks={installedPacks}
          onBack={() => setActiveWorkId(null)}
          onSelectWork={(id) => setActiveWorkId(id)}
          onSelectSession={handleSelectSession}
          onOpenSubagent={onOpenSubagent ?? handleSelectSession}
          onCreateWorkSession={
            onCreateWorkSession
              ? (work, cwd) => onCreateWorkSession(work, cwd, effectiveHostId)
              : undefined
          }
          onOpenFile={onOpenFile}
          onRequestFriction={(action, work, card) =>
            handleRequestFriction(action, work, card)
          }
          onUpdated={() => loadHostWorkData(effectiveHostId)}
        />
      ) : (
        <BridgeControlRoom
          snapshot={snapshot}
          nodeId={effectiveHostId}
          host={activeHost}
          hosts={snapshot.hosts}
          bridgeData={bridgeData}
          works={allKnownWorks}
          sessions={effectiveSessions}
          messagesBySession={effectiveMessages}
          pendingApprovalsBySession={effectivePendingApprovals}
          pendingQuestionsBySession={effectivePendingQuestions}
          refreshing={refreshing}
          busyWorkId={busyWorkId}
          banner={banner}
          onDismissBanner={() => setBanner(null)}
          onSelectHost={(hostId) => setSelectedHostId(hostId)}
          onRefresh={() => void loadHostWorkData(effectiveHostId)}
          onSelectWork={(id) => setActiveWorkId(id)}
          onSelectSession={handleSelectSession}
          onOpenSubagent={onOpenSubagent ?? handleSelectSession}
          onOpenPacks={handleOpenPacks}
          onQuickCreate={handleQuickCreate}
          onResolveWorkPending={handleResolveWorkPending}
          onResolveApproval={handleResolveApproval}
          onAnswerQuestion={handleAnswerQuestion}
          onRespondElicitation={handleRespondElicitation}
          onOpenExternalUrl={handleOpenExternalUrl}
          onOpenFile={onOpenFile}
          onOpenSettings={onOpenSettings}
          coPilotScopeRequest={coPilotScopeRequest}
        />
      )}

      {/* Capability Packs Modal */}
      <CapabilityPacksModal
        open={packsModalOpen}
        nodeId={effectiveHostId}
        packs={installedPacks}
        onClose={() => setPacksModalOpen(false)}
        onPacksChanged={() => {
          void loadHostWorkData(effectiveHostId);
        }}
      />

      {/* Confirmation Guard Modal */}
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
