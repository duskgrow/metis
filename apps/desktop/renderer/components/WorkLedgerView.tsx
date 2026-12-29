import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Archive,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Columns3,
  Compass,
  GitBranch,
  GitFork,
  List,
  MessageSquare,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  Send,
  Server,
  Sparkles,
  WifiOff,
  X,
} from "lucide-react";
import {
  createDefaultGraphViewportMemory,
  type GraphViewportMemory,
  type WorkbenchLedgerTab,
} from "@metis/client-core";
import { useMetisBridge } from "../bridge/context";
import {
  useWorkStream,
  type WorkStreamBatchMeta,
} from "../hooks/use-work-stream";
import {
  useOptionalKeyboard,
  useRegisterNodePeek,
} from "../keyboard/context";
import type { FormattedSemanticQuestionAnswer } from "../bridge/ask-question-semantics";
import {
  isInternalMetisControlCwd,
  sameWorkspacePath,
  type OpenFileReferenceOptions,
  type ParsedFileReference,
} from "../bridge/path-utils";
import type {
  ApprovalDecision,
  BridgePendingInteractionDto,
  DesktopSnapshot,
  ElicitationReplyPayload,
  PendingInteractionTarget,
  SessionItem,
  WorkActionRequest,
  WorkActionResponse,
  WorkArtifactId,
  WorkAskQuoteContextDto,
  WorkAutonomyLevel,
  WorkAutopilotStatusDto,
  WorkBridgeNodeDto,
  WorkConflictResolution,
  WorkGlassBoxCardDto,
  WorkGraphResponse,
  WorkId,
  WorkLensKind,
  WorkLensView,
  WorkRecordDto,
  WorkStatus,
  WorkStreamEventDto,
  WorkTriageRequest,
  WorkWorkspaceDriverKind,
} from "../bridge/types";
import { PendingEnvelopeCard } from "./PendingEnvelopeCard";
import { MetisCheckbox, MetisSelect } from "./primitives/index";
import {
  WorkFrictionConfirm,
  type WorkFrictionConfirmResult,
  type WorkFrictionPayload,
} from "./WorkFrictionConfirm";
import { WorkStageDrawer } from "./WorkGlassCard";
import { WorkGraphView } from "./WorkGraphView";
import type { WorkDagViewport } from "./WorkInteractiveDag";
import { WorkItemHomeView } from "./WorkItemHomeView";
import { WorkLensPanel } from "./WorkLensPanel";
import {
  requiresApproveFriction,
  type WorkHandoffDispatchOptions,
} from "./WorkSharedSections";
import { WorkStatusMark } from "./WorkStatusMark";
import {
  buildFallbackBridgeResponse,
  extractWorkWorkspaces,
  formatBridgeClockTime,
  formatBridgeRelativeTime,
  mergeBridgePendingInteractions,
} from "./bridge-view-utils";
import {
  WORK_LIVE_EXECUTION_LABEL,
  resolveWorkInPlaceAwaitingState,
  resolveWorkIntegrationConflictInfo,
  WORK_MAINLINE_STAGES,
  WORK_STATUS_LABEL,
  formatRelativeIso,
  formatWorkRoleLabel,
  isWorkTerminal,
  resolveDefaultIsolateChecked,
  resolveMainlineStageIndex,
  resolveWorkWorktreeContext,
  type WorkRoleCatalogItem,
} from "./work-view-utils";

export type LedgerTab = WorkbenchLedgerTab;

export interface AutopilotPillPresentation {
  readonly tone: "paused" | "running" | "standby" | "observe";
  readonly label: string;
  readonly title: string;
  readonly autoEnabledCount: number;
  readonly readyAutoCount: number;
}

/**
 * Honest 4-state Autopilot header pill resolver (§4.4.2):
 * - `paused` -> grey dot `自动调度已暂停`
 * - `activeAutoRuns > 0` -> pulsing green dot `自动推进中 (N)`
 * - `!paused && autoEnabledCount > 0` -> static green dot `自动调度待命 (M 待发 / K 项开启)`
 * - `!paused && autoEnabledCount === 0` -> neutral hollow dot `默认人工把关` (NEVER green!)
 */
export function resolveAutopilotPillState(
  autopilot: WorkAutopilotStatusDto,
  works: readonly Pick<WorkRecordDto, "status" | "autonomy">[],
): AutopilotPillPresentation {
  let autoEnabledCount = 0;
  let readyAutoCount = 0;
  for (const w of works) {
    if (isWorkTerminal(w.status)) continue;
    if (w.autonomy === "auto") {
      autoEnabledCount += 1;
      if (w.status === "ready") {
        readyAutoCount += 1;
      }
    }
  }

  if (autopilot.paused) {
    return {
      tone: "paused",
      label: "自动调度已暂停",
      title: "点击恢复自动调度（开启「自动推进」的事项将在就绪时自动派发）",
      autoEnabledCount,
      readyAutoCount,
    };
  }
  if (autopilot.activeAutoRuns > 0) {
    return {
      tone: "running",
      label: `自动推进中 (${autopilot.activeAutoRuns})`,
      title: "后台正在自动推进事项 · 点击暂停新派发（不影响当前运行任务）",
      autoEnabledCount,
      readyAutoCount,
    };
  }
  if (autoEnabledCount > 0) {
    return {
      tone: "standby",
      label: `自动调度待命 (${readyAutoCount} 待发 / ${autoEnabledCount} 项开启)`,
      title: "已开启自动调度，等待就绪事项进入前沿 · 点击暂停自动调度",
      autoEnabledCount,
      readyAutoCount,
    };
  }
  return {
    tone: "observe",
    label: "默认人工把关",
    title:
      "当前事项默认为人工把关（可在单项 ··· 菜单中按需开启「自动推进」）；点击可暂停全局自动调度",
    autoEnabledCount: 0,
    readyAutoCount: 0,
  };
}

export interface WorkLedgerAskRequest {
  readonly work?: WorkRecordDto;
  readonly prompt?: string;
  readonly quote?: WorkAskQuoteContextDto;
  readonly hostId?: string;
}

export interface WorkInspectorTarget {
  readonly hostId: string;
  readonly cwd: string;
  readonly project?: string;
  readonly tab?: "diff" | "files";
}

export interface WorkLedgerViewProps {
  readonly snapshot: DesktopSnapshot;
  readonly selectedWorkId: WorkId | null;
  readonly selectedWorkHostId?: string | null;
  readonly hostScope?: "all" | string;
  readonly onChangeHostScope?: (scope: "all" | string) => void;
  readonly ledgerTab?: LedgerTab;
  readonly onChangeLedgerTab?: (tab: LedgerTab) => void;
  readonly graphViewport?: GraphViewportMemory;
  readonly onChangeGraphViewport?: (next: GraphViewportMemory) => void;
  readonly graphHighlightLabel?: string | null;
  readonly onClearGraphHighlight?: () => void;
  readonly quickCaptureFocusNonce?: number;
  readonly externalRefreshNonce?: number;
  readonly focusedWorkArtifact?: {
    readonly workId: WorkId;
    readonly artifactId: WorkArtifactId;
    readonly nonce: number;
  } | null;
  readonly onSelectWorkId: (workId: WorkId | null, hostId?: string) => void;
  readonly onBackFromWork?: () => void;
  readonly onFocusProjectInGraph?: (projectKey: string) => void;
  readonly onSelectSession: (sessionId: string, hostId?: string) => void;
  readonly onCreateWorkSession?: (
    work: WorkRecordDto,
    cwd?: string | null,
    hostIdOverride?: string,
    explicitRoleId?: string | null,
  ) => Promise<void> | void;
  readonly onDispatchWork?: (
    work: WorkRecordDto,
    cwd?: string,
    opts?: WorkHandoffDispatchOptions,
  ) => Promise<void>;
  readonly rolesCatalog?: readonly WorkRoleCatalogItem[];
  readonly onOpenSubagent?: (subagentId: string, hostId?: string) => void;
  readonly onOpenWorkInspector?: (target: WorkInspectorTarget) => void;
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

type BoardColId =
  | "shaping"
  | "plan_review"
  | "ready"
  | "active"
  | "blocked"
  | "review"
  | "terminal";

const BOARD_COLUMNS: ReadonlyArray<{
  readonly id: BoardColId;
  readonly label: string;
  readonly cold?: boolean;
}> = [
  { id: "shaping", label: "立项", cold: true },
  { id: "plan_review", label: "评审" },
  { id: "ready", label: "就绪" },
  { id: "active", label: "执行" },
  { id: "blocked", label: "阻塞" },
  { id: "review", label: "验收" },
  { id: "terminal", label: "终态", cold: true },
];

const LENS_TABS: readonly { readonly id: WorkLensKind; readonly label: string }[] =
  [
    { id: "learning", label: "间隔复习" },
    { id: "life", label: "周期习惯" },
    { id: "evolution", label: "流程复盘" },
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

function isFrictionGatedReviewCard(
  card: WorkGlassBoxCardDto,
  work?: WorkRecordDto | null,
): boolean {
  return requiresApproveFriction(work, card);
}

function hasActionableShapingProposal(work: WorkRecordDto): boolean {
  if (work.status !== "shaping") return false;
  const split = work.traits?.splitProposal;
  if (
    split &&
    typeof split === "object" &&
    Array.isArray((split as { children?: unknown }).children) &&
    ((split as { children?: unknown[] }).children?.length ?? 0) > 0
  ) {
    return true;
  }
  const triage = work.traits?.intakeTriage;
  if (triage && typeof triage === "object") {
    const st = (triage as { state?: unknown }).state;
    if (st === "suggested_merge" || st === "suggested_conflict") {
      return true;
    }
  }
  return false;
}

function synthesizeFallbackCard(work: WorkRecordDto): WorkGlassBoxCardDto {
  return {
    cardId: `crd_fallback_${work.id}`,
    workId: work.id,
    kind:
      work.status === "review"
        ? "review"
        : work.status === "blocked"
          ? "andon"
          : "digest",
    attentionLevel: "L1",
    createdAt: work.updatedAt,
    l1: {
      badge: WORK_STATUS_LABEL[work.status],
      title: work.title,
      deltaLine: work.summary || "等待进一步推进",
      risk: "low",
      reversible: true,
      intentionalFriction: false,
      confidence: 1,
      actions: [],
    },
    l2: {
      rationale: work.livingSpec || work.summary || "",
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
}

function MicroStageRail({ status }: { readonly status: WorkStatus }) {
  const stageIdx = resolveMainlineStageIndex(status);
  const terminalStopped = status === "composted" || status === "superseded";
  return (
    <span
      className="ledger-micro-rail"
      aria-hidden="true"
      title={`阶段：${WORK_STATUS_LABEL[status]}`}
    >
      {WORK_MAINLINE_STAGES.map((stage, idx) => {
        let dotClass = "is-future";
        if (terminalStopped) {
          dotClass = "is-muted";
        } else if (status === "blocked" && idx === stageIdx) {
          dotClass = "is-blocked";
        } else if (idx < stageIdx) {
          dotClass = "is-done";
        } else if (idx === stageIdx) {
          dotClass = `is-current status-${status}`;
        }
        return (
          <span
            key={stage}
            className={`ledger-micro-dot ${dotClass}`}
          />
        );
      })}
    </span>
  );
}

export function WorkLedgerView({
  snapshot,
  selectedWorkId,
  selectedWorkHostId = null,
  hostScope,
  onChangeHostScope,
  ledgerTab: controlledLedgerTab,
  onChangeLedgerTab,
  graphViewport: controlledGraphViewport,
  onChangeGraphViewport,
  graphHighlightLabel = null,
  onClearGraphHighlight,
  quickCaptureFocusNonce = 0,
  externalRefreshNonce = 0,
  focusedWorkArtifact = null,
  onSelectWorkId,
  onBackFromWork,
  onFocusProjectInGraph,
  onSelectSession,
  onCreateWorkSession,
  onDispatchWork,
  rolesCatalog,
  onOpenSubagent,
  onOpenWorkInspector,
  onAskMetis,
  onOpenFile,
  onAnswerPendingQuestion,
  onResolvePermission,
  onRespondElicitation,
  onReconnectHost,
}: WorkLedgerViewProps) {
  const { bridge } = useMetisBridge();
  const kb = useOptionalKeyboard();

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

  const [localHostId, setLocalHostId] = useState(defaultHostId);
  const [internalLedgerTab, setInternalLedgerTab] = useState<LedgerTab>("list");
  const [internalViewport, setInternalViewport] = useState<GraphViewportMemory>(
    () => createDefaultGraphViewportMemory(),
  );
  const [localHighlightLabel, setLocalHighlightLabel] = useState<string | null>(
    null,
  );

  const ledgerTab = controlledLedgerTab ?? internalLedgerTab;
  const ledgerTabRef = useRef<LedgerTab>(ledgerTab);
  ledgerTabRef.current = ledgerTab;
  const setLedgerTab = useCallback(
    (next: LedgerTab) => {
      if (controlledLedgerTab === undefined) {
        setInternalLedgerTab(next);
      }
      onChangeLedgerTab?.(next);
    },
    [controlledLedgerTab, onChangeLedgerTab],
  );

  const viewportMemory = controlledGraphViewport ?? internalViewport;
  const viewportMemoryRef = useRef(viewportMemory);
  viewportMemoryRef.current = viewportMemory;

  const updateViewportMemory = useCallback(
    (
      updater:
        | GraphViewportMemory
        | ((prev: GraphViewportMemory) => GraphViewportMemory),
    ) => {
      const next =
        typeof updater === "function"
          ? updater(viewportMemoryRef.current)
          : updater;
      viewportMemoryRef.current = next;
      if (controlledGraphViewport === undefined) {
        setInternalViewport(next);
      }
      onChangeGraphViewport?.(next);
    },
    [controlledGraphViewport, onChangeGraphViewport],
  );

  const projectFilter = viewportMemory.projectFilter;
  const graphIncludeTerminal = viewportMemory.includeTerminal;
  const graphDirection = viewportMemory.direction;
  const inspectedWorkId = viewportMemory.selectedNodeId;
  const highlightedNodeIds = viewportMemory.highlightedNodeIds ?? null;
  const effectiveHighlightLabel = graphHighlightLabel ?? localHighlightLabel;

  // Shared search + List/Board UI state
  const [searchQuery, setSearchQuery] = useState("");
  const [foldRunning, setFoldRunning] = useState(false);
  const [terminalExpanded, setTerminalExpanded] = useState(false);
  const [terminalVisibleLimit, setTerminalVisibleLimit] = useState(40);
  const [collapsedBoardCols, setCollapsedBoardCols] = useState<
    Readonly<Record<string, boolean>>
  >({ shaping: false, terminal: true });
  const [selectedBulkIds, setSelectedBulkIds] = useState<readonly WorkId[]>([]);
  const [bulkBusy, setBulkBusy] = useState(false);

  // Autopilot status state
  const [autopilot, setAutopilot] = useState<WorkAutopilotStatusDto | null>(
    null,
  );
  const [autopilotSupported, setAutopilotSupported] = useState(false);
  const [autopilotBusy, setAutopilotBusy] = useState(false);

  const [refreshing, setRefreshing] = useState(false);
  const [busyWorkId, setBusyWorkId] = useState<WorkId | null>(null);
  const [banner, setBanner] = useState<LedgerBanner | null>(null);
  const [deferredIds, setDeferredIds] = useState<readonly string[]>([]);
  const [feedOpen, setFeedOpen] = useState(false);
  const [quickInput, setQuickInput] = useState("");
  const [quickWorkspace, setQuickWorkspace] = useState("");
  const [creatingQuick, setCreatingQuick] = useState(false);
  const [promotingSessionId, setPromotingSessionId] = useState<string | null>(
    null,
  );
  const [drawerRefreshSeq, setDrawerRefreshSeq] = useState(0);
  const [homeRefreshSeq, setHomeRefreshSeq] = useState(0);

  // Graph data state
  const [graphData, setGraphData] = useState<WorkGraphResponse | null>(null);
  const [graphLoading, setGraphLoading] = useState(false);

  // Lens state
  const [lensKind, setLensKind] = useState<WorkLensKind>("learning");
  const lensKindRef = useRef<WorkLensKind>(lensKind);
  lensKindRef.current = lensKind;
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
  const frictionHostIdRef = useRef<string>("");

  const mountedRef = useRef(true);
  const loadReqSeqRef = useRef(0);
  const graphReqSeqRef = useRef(0);
  const autopilotReqSeqRef = useRef(0);
  const lensReqSeqRef = useRef(0);
  const lastQuickFocusNonceRef = useRef(0);
  const quickInputRef = useRef<HTMLInputElement | null>(null);
  const offlineRecoveryKeyRef = useRef<string | null>(null);

  const controlledSpecificHostId =
    hostScope &&
    hostScope !== "all" &&
    snapshot.hosts.some((h) => h.id === hostScope)
      ? hostScope
      : "";

  const effectiveHostId =
    controlledSpecificHostId ||
    (localHostId && snapshot.hosts.some((h) => h.id === localHostId)
      ? localHostId
      : defaultHostId);
  const effectiveHostIdRef = useRef(effectiveHostId);
  effectiveHostIdRef.current = effectiveHostId;
  const prevHostIdRef = useRef(effectiveHostId);
  const selectedWorkIdRef = useRef(selectedWorkId);
  selectedWorkIdRef.current = selectedWorkId;
  const selectedWorkHostIdRef = useRef(selectedWorkHostId);
  selectedWorkHostIdRef.current = selectedWorkHostId;

  const validSelectedWorkHostId =
    selectedWorkId &&
    selectedWorkHostId &&
    snapshot.hosts.some((h) => h.id === selectedWorkHostId)
      ? selectedWorkHostId
      : "";
  const workItemHostId = validSelectedWorkHostId || effectiveHostId;

  const handleSelectHost = useCallback(
    (nextHostId: string) => {
      setLocalHostId(nextHostId);
      onChangeHostScope?.(nextHostId);
    },
    [onChangeHostScope],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!localHostId && defaultHostId) {
      setLocalHostId(defaultHostId);
    }
  }, [defaultHostId, localHostId]);

  useEffect(() => {
    if (prevHostIdRef.current === effectiveHostId) return;
    prevHostIdRef.current = effectiveHostId;
    offlineRecoveryKeyRef.current = null;
    loadReqSeqRef.current += 1;
    graphReqSeqRef.current += 1;
    autopilotReqSeqRef.current += 1;
    lensReqSeqRef.current += 1;
    setBanner(null);
    setBusyWorkId(null);
    setDeferredIds([]);
    setSelectedBulkIds([]);
    setBulkBusy(false);
    setFrictionRequest(null);
    setFrictionError(null);
    setFrictionBusy(false);
    setGraphData(null);
    setLensView(null);
    setLensError(null);
    setLensUnsupported(false);
    setAutopilot(null);
    setAutopilotSupported(false);
    if (viewportMemoryRef.current.selectedNodeId !== null) {
      updateViewportMemory((prev) => ({ ...prev, selectedNodeId: null }));
    }
    const keepSelectedWork =
      Boolean(selectedWorkIdRef.current) &&
      selectedWorkHostIdRef.current === effectiveHostId;
    if (!keepSelectedWork) {
      onSelectWorkId(null);
    }
  }, [effectiveHostId, onSelectWorkId, updateViewportMemory]);

  useEffect(() => {
    if (
      !quickCaptureFocusNonce ||
      quickCaptureFocusNonce <= lastQuickFocusNonceRef.current
    ) {
      return;
    }
    lastQuickFocusNonceRef.current = quickCaptureFocusNonce;
    setLedgerTab("list");
    requestAnimationFrame(() => {
      quickInputRef.current?.focus();
    });
  }, [quickCaptureFocusNonce, setLedgerTab]);

  const closeStageDrawer = useCallback(() => {
    updateViewportMemory((prev) =>
      prev.selectedNodeId === null ? prev : { ...prev, selectedNodeId: null },
    );
  }, [updateViewportMemory]);

  const stageDrawerOpen = Boolean(
    inspectedWorkId &&
      !selectedWorkId &&
      (ledgerTab === "list" || ledgerTab === "board" || ledgerTab === "graph"),
  );

  // Layer 5 in KeyboardProvider's 9-layer Esc priority stack
  useRegisterNodePeek(stageDrawerOpen, closeStageDrawer);

  // Standalone Esc fallback when KeyboardContext is absent in unit tests
  useEffect(() => {
    if (kb || !stageDrawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape") return;
      if (
        document.querySelector(
          ".modal-backdrop, .popover-menu, .session-context-menu, .cmdk-modal, .work-modal-backdrop, .work-split-menu-pop",
        )
      ) {
        return;
      }
      const activeEl = document.activeElement;
      if (
        activeEl &&
        (activeEl.tagName === "INPUT" ||
          activeEl.tagName === "TEXTAREA" ||
          activeEl.tagName === "SELECT" ||
          (activeEl as HTMLElement).isContentEditable)
      ) {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      closeStageDrawer();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeStageDrawer, kb, stageDrawerOpen]);

  const activeHost = useMemo(
    () => snapshot.hosts.find((h) => h.id === effectiveHostId) ?? null,
    [effectiveHostId, snapshot.hosts],
  );
  const hostWorkState = effectiveHostId
    ? snapshot.workByNode?.[effectiveHostId]
    : undefined;
  const works = hostWorkState?.works ?? [];
  const cardsByWorkId = hostWorkState?.cardsByWorkId ?? {};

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

  const bridgeNodeByWorkId = useMemo(() => {
    const map = new Map<WorkId, WorkBridgeNodeDto>();
    for (const c of bridgeData.connectedClusters) {
      for (const n of c.nodes) map.set(n.work.id, n);
    }
    for (const n of bridgeData.standaloneWorks) {
      map.set(n.work.id, n);
    }
    return map;
  }, [bridgeData.connectedClusters, bridgeData.standaloneWorks]);

  const getCardForWork = useCallback(
    (work: WorkRecordDto): WorkGlassBoxCardDto => {
      if (cardsByWorkId[work.id]) return cardsByWorkId[work.id]!;
      const bn = bridgeNodeByWorkId.get(work.id);
      if (bn) return bn.card;
      return synthesizeFallbackCard(work);
    },
    [bridgeNodeByWorkId, cardsByWorkId],
  );

  const matchesFacetFilters = useCallback(
    (w: WorkRecordDto): boolean => {
      if (
        projectFilter &&
        (w.projectKey ?? "").toLowerCase() !== projectFilter.toLowerCase()
      ) {
        return false;
      }
      const q = searchQuery.trim().toLowerCase();
      if (!q) return true;
      const hay = [w.id, w.title, w.summary, w.projectKey ?? ""]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    },
    [projectFilter, searchQuery],
  );

  const filteredWorks = useMemo(
    () => allKnownWorks.filter(matchesFacetFilters),
    [allKnownWorks, matchesFacetFilters],
  );

  // Graph data filtered by shared project + search facets
  const hostGraph = useMemo<WorkGraphResponse | null>(() => {
    const base = graphData ?? hostWorkState?.graph ?? null;
    const sourceWorks = base ? base.works : allKnownWorks;
    if (sourceWorks.length === 0 && !base) return null;

    const visibleGraphWorks = sourceWorks.filter((w) => {
      if (!graphIncludeTerminal && isWorkTerminal(w.status)) return false;
      return matchesFacetFilters(w);
    });
    const idSet = new Set(visibleGraphWorks.map((w) => w.id));
    if (base) {
      return {
        ...base,
        works: visibleGraphWorks,
        edges: base.edges.filter(
          (e) => idSet.has(e.fromId) && idSet.has(e.toId),
        ),
        readyFrontier: base.readyFrontier.filter((f) => idSet.has(f.work.id)),
      };
    }
    const counts: Record<WorkStatus, number> = {
      shaping: 0,
      plan_review: 0,
      ready: 0,
      active: 0,
      blocked: 0,
      review: 0,
      done: 0,
      superseded: 0,
      composted: 0,
    };
    for (const w of visibleGraphWorks) counts[w.status] += 1;
    return {
      ok: true,
      works: visibleGraphWorks,
      edges: [],
      readyFrontier: visibleGraphWorks
        .filter((w) => w.status === "ready")
        .map((w) => ({
          work: w,
          computedScore: w.priorityScore,
          focusWeight: 1,
          urgency: 0,
          downstreamBlocksCount: 0,
        })),
      mermaid: "",
      counts,
    };
  }, [
    allKnownWorks,
    graphData,
    graphIncludeTerminal,
    hostWorkState?.graph,
    matchesFacetFilters,
  ]);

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

  const projectCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const w of allKnownWorks) {
      if (isWorkTerminal(w.status)) continue;
      if (w.projectKey?.trim()) {
        const key = w.projectKey.trim();
        map.set(key, (map.get(key) ?? 0) + 1);
      }
    }
    return map;
  }, [allKnownWorks]);

  const activeNonTerminalCount = useMemo(
    () => allKnownWorks.filter((w) => !isWorkTerminal(w.status)).length,
    [allKnownWorks],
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
      const seq = (graphReqSeqRef.current += 1);
      setGraphLoading(true);
      try {
        const res = await bridge.getWorkGraph(hostId, {
          ...(projectFilter ? { projectKey: projectFilter } : {}),
          includeTerminal: graphIncludeTerminal,
          direction: graphDirection,
        });
        if (
          !mountedRef.current ||
          effectiveHostIdRef.current !== hostId ||
          graphReqSeqRef.current !== seq
        ) {
          return;
        }
        if (res.ok && res.graph) {
          setGraphData(res.graph);
        }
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
    [bridge, graphDirection, graphIncludeTerminal, projectFilter],
  );

  const loadAutopilot = useCallback(
    async (hostId: string) => {
      if (!hostId || !bridge.getWorkAutopilot) {
        setAutopilotSupported(false);
        setAutopilot(null);
        return;
      }
      const seq = (autopilotReqSeqRef.current += 1);
      try {
        const res = await bridge.getWorkAutopilot(hostId);
        if (
          !mountedRef.current ||
          effectiveHostIdRef.current !== hostId ||
          autopilotReqSeqRef.current !== seq
        ) {
          return;
        }
        if (res.supported === false || !res.ok || !res.data?.autopilot) {
          setAutopilotSupported(false);
          setAutopilot(null);
          return;
        }
        setAutopilotSupported(true);
        setAutopilot(res.data.autopilot);
      } catch {
        if (
          mountedRef.current &&
          effectiveHostIdRef.current === hostId &&
          autopilotReqSeqRef.current === seq
        ) {
          setAutopilotSupported(false);
          setAutopilot(null);
        }
      }
    },
    [bridge],
  );

  const loadLens = useCallback(
    async (hostId: string, kind: WorkLensKind) => {
      if (!hostId || !bridge.getWorkLens) return;
      const seq = (lensReqSeqRef.current += 1);
      setLensLoading(true);
      setLensError(null);
      setLensUnsupported(false);
      try {
        const res = await bridge.getWorkLens(hostId, kind);
        if (
          !mountedRef.current ||
          effectiveHostIdRef.current !== hostId ||
          lensReqSeqRef.current !== seq
        ) {
          return;
        }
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
        if (
          mountedRef.current &&
          effectiveHostIdRef.current === hostId &&
          lensReqSeqRef.current === seq
        ) {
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
    if (effectiveHostId && activeHostStatus === "online") {
      void loadAutopilot(effectiveHostId);
    }
  }, [activeHostStatus, effectiveHostId, loadAutopilot]);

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

  // Refresh graph, drawer & L2 home when external actions (e.g. QuickSummonBar) mutate Work state
  useEffect(() => {
    if (!externalRefreshNonce || !effectiveHostId || activeHostStatus !== "online") {
      return;
    }
    void loadHostWorkData(effectiveHostId);
    if (ledgerTab === "graph") {
      void loadGraph(effectiveHostId);
    }
    setDrawerRefreshSeq((n) => n + 1);
    if (selectedWorkIdRef.current) {
      setHomeRefreshSeq((n) => n + 1);
    }
  }, [
    activeHostStatus,
    effectiveHostId,
    externalRefreshNonce,
    ledgerTab,
    loadGraph,
    loadHostWorkData,
  ]);

  // Real-time Work stream subscription via /api/metis/work/stream
  const streamHostId = selectedWorkId ? workItemHostId : effectiveHostId;
  const streamHostIdRef = useRef(streamHostId);
  streamHostIdRef.current = streamHostId;
  const streamHost = useMemo(
    () => snapshot.hosts.find((h) => h.id === streamHostId) ?? null,
    [snapshot.hosts, streamHostId],
  );
  const streamHostWorkState = streamHostId
    ? snapshot.workByNode?.[streamHostId]
    : undefined;

  const handleWorkStreamEvents = useCallback(
    (batch: readonly WorkStreamEventDto[], meta: WorkStreamBatchMeta) => {
      if (!mountedRef.current || streamHostIdRef.current !== meta.hostId) {
        return;
      }
      const curSelectedWorkId = selectedWorkIdRef.current;
      if (curSelectedWorkId) {
        const touchesSelected =
          meta.resyncRequired ||
          batch.some((ev) => !ev.workId || ev.workId === curSelectedWorkId);
        if (touchesSelected) {
          setHomeRefreshSeq((n) => n + 1);
        }
      }
      if (effectiveHostIdRef.current === meta.hostId) {
        void loadHostWorkData(meta.hostId);
        if (ledgerTabRef.current === "graph") {
          void loadGraph(meta.hostId);
        }
        void loadAutopilot(meta.hostId);
        setDrawerRefreshSeq((n) => n + 1);
      } else {
        if (bridge.loadWorkBridge) void bridge.loadWorkBridge(meta.hostId);
        if (bridge.loadWorkDigest) void bridge.loadWorkDigest(meta.hostId);
      }
    },
    [bridge, loadAutopilot, loadGraph, loadHostWorkData],
  );

  const bridgeSupervisedStream =
    streamHostWorkState?.streamRevision !== undefined ||
    (Boolean(streamHostId) &&
      bridge.isWorkStreamSupervised?.(streamHostId) === true);

  useWorkStream({
    hostId: streamHostId,
    hostStatus: streamHost?.status ?? null,
    bridge,
    enabled:
      !bridgeSupervisedStream &&
      Boolean(streamHostId) &&
      streamHost?.status === "online" &&
      streamHostWorkState?.status !== "unsupported",
    onEvents: handleWorkStreamEvents,
  });

  const prevSupervisedStreamRef = useRef<{
    readonly hostId: string;
    readonly rev: number;
  } | null>(null);
  useEffect(() => {
    if (!streamHostId || !bridgeSupervisedStream) {
      prevSupervisedStreamRef.current = null;
      return;
    }
    const rev = streamHostWorkState?.streamRevision;
    if (rev === undefined) {
      prevSupervisedStreamRef.current = { hostId: streamHostId, rev: 0 };
      return;
    }
    const prev = prevSupervisedStreamRef.current;
    prevSupervisedStreamRef.current = { hostId: streamHostId, rev };
    if (!prev || prev.hostId !== streamHostId || prev.rev === rev) {
      return;
    }
    const curSelectedWorkId = selectedWorkIdRef.current;
    const touched = streamHostWorkState?.lastTouchedWorkIds;
    const resync = streamHostWorkState?.lastStreamResync === true;
    if (curSelectedWorkId) {
      const touchesSelected =
        resync ||
        !touched ||
        touched.length === 0 ||
        touched.includes(curSelectedWorkId);
      if (touchesSelected) {
        setHomeRefreshSeq((n) => n + 1);
      }
    }
    if (effectiveHostIdRef.current === streamHostId) {
      if (ledgerTabRef.current === "graph") {
        void loadGraph(streamHostId);
      } else if (ledgerTabRef.current === "lenses") {
        void loadLens(streamHostId, lensKindRef.current);
      }
      setDrawerRefreshSeq((n) => n + 1);
    }
  }, [
    bridgeSupervisedStream,
    loadGraph,
    loadLens,
    streamHostId,
    streamHostWorkState?.lastStreamResync,
    streamHostWorkState?.lastTouchedWorkIds,
    streamHostWorkState?.streamRevision,
  ]);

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

  const pendingByWorkId = useMemo(() => {
    const map = new Map<WorkId, BridgePendingInteractionDto[]>();
    for (const p of visiblePending) {
      if (!p.source.workId) continue;
      const list = map.get(p.source.workId) ?? [];
      list.push(p);
      map.set(p.source.workId, list);
    }
    return map;
  }, [visiblePending]);

  const unboundPending = useMemo(
    () => visiblePending.filter((p) => !p.source.workId),
    [visiblePending],
  );

  const hostSessions = useMemo(
    () =>
      snapshot.sessions.filter(
        (s) => !s.archived && (!effectiveHostId || s.hostId === effectiveHostId),
      ),
    [effectiveHostId, snapshot.sessions],
  );

  // Active execution & blocking attention sets for interactive DAG node pulse
  const { activeWorkIds, blockedWorkIds } = useMemo(() => {
    const activeSet = new Set<WorkId>();
    const blockedSet = new Set<WorkId>();
    for (const w of allKnownWorks) {
      if (w.status === "blocked") blockedSet.add(w.id);
      if (
        w.liveExecution?.state === "running" ||
        w.liveExecution?.state === "auditing"
      ) {
        activeSet.add(w.id);
      }
      if (
        w.liveExecution?.state === "waiting_human" ||
        w.liveExecution?.state === "needs_input"
      ) {
        blockedSet.add(w.id);
      }
    }
    const hostSessionById = new Map(hostSessions.map((s) => [s.id, s]));
    const checkBridgeNode = (node: WorkBridgeNodeDto) => {
      for (const sub of node.activeSubagents) {
        const live = hostSessionById.get(sub.sessionId);
        if (live) {
          if (live.status === "running") activeSet.add(node.work.id);
          continue;
        }
        const st = sub.state.toLowerCase();
        if (st === "running" || st === "working" || st === "in_progress") {
          activeSet.add(node.work.id);
        }
      }
      for (const sess of node.boundSessions) {
        const live = hostSessionById.get(sess.sessionId);
        if (live) continue;
        const st = sess.state.toLowerCase();
        if (st === "running" || st === "working" || st === "in_progress") {
          activeSet.add(node.work.id);
        } else if (st === "approval" || st === "question") {
          blockedSet.add(node.work.id);
        }
      }
    };
    for (const cluster of bridgeData.connectedClusters) {
      for (const node of cluster.nodes) checkBridgeNode(node);
    }
    for (const node of bridgeData.standaloneWorks) checkBridgeNode(node);
    const bindings = bridgeData.sessionBindings ?? {};
    for (const s of hostSessions) {
      const boundWorkId = bindings[s.id] ?? s.pendingWorkId;
      if (!boundWorkId) continue;
      if (s.status === "running") activeSet.add(boundWorkId);
      if (s.status === "approval" || s.status === "question") {
        blockedSet.add(boundWorkId);
      }
    }
    for (const pending of visiblePending) {
      if (pending.source.workId && pending.blocking) {
        blockedSet.add(pending.source.workId);
      }
    }
    return { activeWorkIds: activeSet, blockedWorkIds: blockedSet };
  }, [
    allKnownWorks,
    bridgeData.connectedClusters,
    bridgeData.sessionBindings,
    bridgeData.standaloneWorks,
    hostSessions,
    visiblePending,
  ]);

  // Urgency-grouped List buckets
  const listGroups = useMemo(() => {
    const needsDecision: WorkRecordDto[] = [];
    const running: WorkRecordDto[] = [];
    const queue: WorkRecordDto[] = [];
    const terminal: WorkRecordDto[] = [];

    const sorted = [...filteredWorks].sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
    for (const w of sorted) {
      if (isWorkTerminal(w.status)) {
        terminal.push(w);
        continue;
      }
      const card = getCardForWork(w);
      const hasPending = (pendingByWorkId.get(w.id)?.length ?? 0) > 0;
      const isPlanReviewAwaiting =
        w.status === "plan_review" &&
        w.liveExecution?.state !== "auditing" &&
        w.liveExecution?.state !== "running";
      const isUrgent =
        card.kind === "conflict" ||
        w.status === "review" ||
        w.status === "blocked" ||
        isPlanReviewAwaiting ||
        hasPending ||
        hasActionableShapingProposal(w);
      if (isUrgent) {
        needsDecision.push(w);
      } else if (w.status === "active" || w.status === "plan_review") {
        running.push(w);
      } else {
        queue.push(w);
      }
    }

    // Order needsDecision: conflict/blocked first, then plan_review, then review, then shaping triage
    const decisionRank = (w: WorkRecordDto) => {
      if (getCardForWork(w).kind === "conflict") return 0;
      if (w.status === "blocked") return 1;
      if (w.status === "plan_review") return 2;
      if (w.status === "review") return 3;
      return 4;
    };
    needsDecision.sort(
      (a, b) =>
        decisionRank(a) - decisionRank(b) ||
        b.updatedAt.localeCompare(a.updatedAt),
    );

    return { needsDecision, running, queue, terminal };
  }, [filteredWorks, getCardForWork, pendingByWorkId]);

  const flatVisibleListWorks = useMemo(() => {
    const out: WorkRecordDto[] = [
      ...listGroups.needsDecision,
      ...(foldRunning ? [] : listGroups.running),
      ...listGroups.queue,
      ...(terminalExpanded ? listGroups.terminal : []),
    ];
    return out;
  }, [foldRunning, listGroups, terminalExpanded]);

  // Board buckets (7 columns)
  const boardColumnsData = useMemo(() => {
    const buckets: Record<BoardColId, WorkRecordDto[]> = {
      shaping: [],
      plan_review: [],
      ready: [],
      active: [],
      blocked: [],
      review: [],
      terminal: [],
    };
    for (const w of filteredWorks) {
      if (
        w.status === "done" ||
        w.status === "superseded" ||
        w.status === "composted"
      ) {
        buckets.terminal.push(w);
      } else {
        buckets[w.status].push(w);
      }
    }
    return buckets;
  }, [filteredWorks]);

  const unboundHostSessions = useMemo(
    () =>
      hostSessions
        .filter(
          (s) =>
            s.origin !== "subagent" &&
            s.origin !== "sidecar" &&
            s.roleId !== "reviewer" &&
            !s.isDraft &&
            !s.id.startsWith("draft:") &&
            !bridgeData.sessionBindings[s.id],
        )
        .sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0)),
    [bridgeData.sessionBindings, hostSessions],
  );

  const hasAnyWorks =
    allKnownWorks.length > 0 ||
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

  // Dedicated L2 WorkItemHomeView host data
  const workItemHost = useMemo(
    () => snapshot.hosts.find((h) => h.id === workItemHostId) ?? null,
    [snapshot.hosts, workItemHostId],
  );
  const workItemHostState = workItemHostId
    ? snapshot.workByNode?.[workItemHostId]
    : undefined;
  const workItemBridgeData = useMemo(() => {
    if (workItemHostId === effectiveHostId) return bridgeData;
    const itemWorks = workItemHostState?.works ?? [];
    const itemCards = workItemHostState?.cardsByWorkId ?? {};
    return (
      workItemHostState?.bridge ??
      buildFallbackBridgeResponse({
        works: itemWorks,
        cardsByWorkId: itemCards,
        graph: workItemHostState?.graph,
        sessions: snapshot.sessions,
        hostId: workItemHostId,
      })
    );
  }, [
    bridgeData,
    effectiveHostId,
    snapshot.sessions,
    workItemHostId,
    workItemHostState?.bridge,
    workItemHostState?.cardsByWorkId,
    workItemHostState?.graph,
    workItemHostState?.works,
  ]);
  const workItemAllKnownWorks = useMemo(() => {
    if (workItemHostId === effectiveHostId) return allKnownWorks;
    const map = new Map<WorkId, WorkRecordDto>();
    for (const w of workItemHostState?.works ?? []) map.set(w.id, w);
    for (const c of workItemBridgeData.connectedClusters) {
      for (const n of c.nodes) map.set(n.work.id, n.work);
    }
    for (const n of workItemBridgeData.standaloneWorks) {
      map.set(n.work.id, n.work);
    }
    return [...map.values()];
  }, [
    allKnownWorks,
    effectiveHostId,
    workItemBridgeData.connectedClusters,
    workItemBridgeData.standaloneWorks,
    workItemHostId,
    workItemHostState?.works,
  ]);
  const workItemGraphEdges =
    workItemHostId === effectiveHostId
      ? hostGraph?.edges
      : workItemHostState?.graph?.edges;
  const workItemIsHydrating =
    workItemHostId === effectiveHostId
      ? isHydrating
      : snapshot.bootStatus === "booting" ||
        (snapshot.hosts.length > 0 &&
          !workItemHostState &&
          workItemHost?.status !== "offline") ||
        workItemHostState?.status === "loading";
  const workItemIsOffline =
    workItemHostId === effectiveHostId
      ? isOffline
      : workItemHost?.status === "offline" ||
        (workItemHost?.status !== "online" &&
          workItemHostState?.status === "offline");
  const workItemIsUnsupported =
    workItemHostId === effectiveHostId
      ? isUnsupported
      : workItemHostState?.status === "unsupported";
  const workItemIsError =
    workItemHostId === effectiveHostId
      ? isError
      : workItemHostState?.status === "error";

  const alternateOnlineHost = snapshot.hosts.find(
    (h) => h.id !== effectiveHostId && h.status === "online",
  );

  // Unified Right Micro Stage Drawer derived context
  const inspectedWork = useMemo(
    () => (inspectedWorkId ? (worksById.get(inspectedWorkId) ?? null) : null),
    [inspectedWorkId, worksById],
  );
  const inspectedCard = useMemo(
    () => (inspectedWork ? getCardForWork(inspectedWork) : null),
    [getCardForWork, inspectedWork],
  );
  const inspectedPendingItems = useMemo(
    () => (inspectedWork ? (pendingByWorkId.get(inspectedWork.id) ?? []) : []),
    [inspectedWork, pendingByWorkId],
  );
  const inspectedBoundSessionIds = useMemo(() => {
    if (!inspectedWork) return [] as readonly string[];
    const bindings = bridgeData.sessionBindings ?? {};
    const boundIds: string[] = [];
    const seen = new Set<string>();
    const add = (sid: string | undefined) => {
      const trimmed = sid?.trim();
      if (!trimmed || seen.has(trimmed)) return;
      seen.add(trimmed);
      boundIds.push(trimmed);
    };
    for (const [sid, wid] of Object.entries(bindings)) {
      if (wid === inspectedWork.id) add(sid);
    }
    const bn = bridgeNodeByWorkId.get(inspectedWork.id);
    for (const s of bn?.boundSessions ?? []) add(s.sessionId);
    for (const s of hostSessions) {
      if (s.pendingWorkId === inspectedWork.id) add(s.id);
    }
    return boundIds;
  }, [
    bridgeData.sessionBindings,
    bridgeNodeByWorkId,
    hostSessions,
    inspectedWork,
  ]);
  const inspectedBoundSessions = useMemo(() => {
    if (!inspectedWork || inspectedBoundSessionIds.length === 0) return [];
    const boundSet = new Set(inspectedBoundSessionIds);
    const list = hostSessions.filter((s) => boundSet.has(s.id));
    const priority = (s: SessionItem) =>
      s.status === "approval"
        ? 0
        : s.status === "question"
          ? 1
          : s.status === "running"
            ? 2
            : 3;
    return list.sort(
      (a, b) =>
        priority(a) - priority(b) || (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0),
    );
  }, [hostSessions, inspectedBoundSessionIds, inspectedWork]);
  const inspectedActiveSession = useMemo(
    () =>
      inspectedBoundSessions.find(
        (s) =>
          s.status === "running" ||
          s.status === "approval" ||
          s.status === "question",
      ) ?? null,
    [inspectedBoundSessions],
  );
  const resolveWorkCwd = useCallback(
    (w: WorkRecordDto | null): string | undefined => {
      if (!w) return undefined;
      if (w.workspaceMountId) {
        const mountNode = bridgeNodeByWorkId.get(w.id)?.mount;
        const mountRoot =
          mountNode && mountNode.id === w.workspaceMountId
            ? mountNode.rootPath?.trim()
            : undefined;
        if (mountRoot && !isInternalMetisControlCwd(mountRoot)) return mountRoot;
        const activeLeasePath = w.activeLeases?.find(
          (l) =>
            l.status === "active" &&
            l.mountId === w.workspaceMountId &&
            l.checkoutPath?.trim() &&
            !isInternalMetisControlCwd(l.checkoutPath),
        )?.checkoutPath?.trim();
        if (activeLeasePath) return activeLeasePath;
      }
      const workspaces = extractWorkWorkspaces(w);
      const wsEntries = activeHost?.workspaceEntries ?? [];
      for (const candidate of workspaces) {
        if (
          candidate.startsWith("/") ||
          candidate.startsWith("~") ||
          /^[A-Za-z]:[\\/]/.test(candidate)
        ) {
          if (!isInternalMetisControlCwd(candidate)) return candidate;
          continue;
        }
        const match = wsEntries.find(
          (e) =>
            e.project.toLowerCase() === candidate.toLowerCase() ||
            sameWorkspacePath(e.cwd, candidate),
        );
        if (match?.cwd && !isInternalMetisControlCwd(match.cwd)) return match.cwd;
      }
      if (w.projectKey) {
        const match = wsEntries.find(
          (e) =>
            e.project.toLowerCase() === w.projectKey!.toLowerCase() ||
            sameWorkspacePath(e.cwd, w.projectKey!),
        );
        if (match?.cwd && !isInternalMetisControlCwd(match.cwd)) return match.cwd;
      }
      return undefined;
    },
    [activeHost?.workspaceEntries, bridgeNodeByWorkId],
  );
  const inspectedWorkCwd = useMemo(() => {
    if (!inspectedWork) return undefined;
    return resolveWorkCwd(inspectedWork);
  }, [inspectedWork, resolveWorkCwd]);

  const selectInspectedWork = useCallback(
    (workId: WorkId | null) => {
      updateViewportMemory((prev) =>
        prev.selectedNodeId === workId
          ? prev
          : { ...prev, selectedNodeId: workId },
      );
    },
    [updateViewportMemory],
  );

  const handleToggleAutopilot = async () => {
    const hostId = effectiveHostIdRef.current;
    if (!hostId || !bridge.updateWorkAutopilot || !autopilot || autopilotBusy) {
      return;
    }
    setAutopilotBusy(true);
    try {
      const res = await bridge.updateWorkAutopilot(hostId, {
        paused: !autopilot.paused,
      });
      if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
      if (res.ok && res.data?.autopilot) {
        setAutopilot(res.data.autopilot);
      } else {
        setBanner({ tone: "error", text: res.error ?? "切换自动推进状态失败" });
      }
    } finally {
      if (mountedRef.current) setAutopilotBusy(false);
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
        projectKey: quickWorkspace.trim() || projectFilter || null,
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
      if (ledgerTabRef.current === "graph") void loadGraph(hostId);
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
      if (ledgerTabRef.current === "graph") void loadGraph(hostId);
    } finally {
      if (mountedRef.current) setPromotingSessionId(null);
    }
  };

  const handleRequestFriction = useCallback(
    (
      action: "approve" | "land_integration" | "compost" | "supersede" | "resolve_conflict",
      work: WorkRecordDto,
      card?: WorkGlassBoxCardDto,
      opts?: {
        readonly resolution?: WorkConflictResolution;
        readonly explicitChecklist?: readonly string[];
        readonly reason?: string;
        readonly hostId?: string;
        readonly candidateWorks?: readonly WorkRecordDto[];
        readonly toStatus?: WorkStatus;
        readonly commitInPlace?: boolean;
        readonly commitPaths?: readonly string[];
        readonly commitMessage?: string;
      },
    ) => {
      frictionHostIdRef.current = opts?.hostId ?? effectiveHostIdRef.current;
      const pool = opts?.candidateWorks ?? allKnownWorks;
      setFrictionError(null);
      setFrictionRequest({
        action,
        work,
        card,
        ...(opts?.toStatus ? { toStatus: opts.toStatus } : {}),
        ...(opts?.resolution ? { resolution: opts.resolution } : {}),
        ...(opts?.explicitChecklist
          ? { explicitChecklist: opts.explicitChecklist }
          : {}),
        ...(opts?.reason ? { reason: opts.reason } : {}),
        ...(typeof opts?.commitInPlace === "boolean"
          ? { commitInPlace: opts.commitInPlace }
          : {}),
        ...(opts?.commitPaths !== undefined
          ? { commitPaths: opts.commitPaths }
          : {}),
        ...(opts?.commitMessage ? { commitMessage: opts.commitMessage } : {}),
        candidateTargets: pool.filter(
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
    const hostId = frictionHostIdRef.current || effectiveHostIdRef.current;
    if (!frictionRequest || !hostId || !bridge.performWorkAction) return;
    setFrictionBusy(true);
    setFrictionError(null);

    if (frictionRequest.batchWorks && frictionRequest.batchWorks.length > 1) {
      const batchTargets = frictionRequest.batchWorks;
      const succeededIds = new Set<WorkId>();
      let firstError: string | null = null;
      try {
        for (const target of batchTargets) {
          if (
            !mountedRef.current ||
            effectiveHostIdRef.current !== hostId ||
            (frictionHostIdRef.current && frictionHostIdRef.current !== hostId)
          ) {
            return;
          }
          const res = await bridge.performWorkAction(hostId, {
            workId: target.id,
            action: frictionRequest.action,
            checkedItems: result.checkedItems,
            frictionAck: {
              confirmed: true,
              checkedItems: result.checkedItems,
              ...(result.reason ? { reason: result.reason } : {}),
            },
            ...(result.reason ? { reason: result.reason } : {}),
            ...(result.cascade ? { cascade: true } : {}),
          });
          if (
            !mountedRef.current ||
            effectiveHostIdRef.current !== hostId ||
            (frictionHostIdRef.current && frictionHostIdRef.current !== hostId)
          ) {
            return;
          }
          if (res.ok) {
            succeededIds.add(target.id);
          } else if (!firstError) {
            firstError = res.error ?? "部分事项弃用失败";
          }
        }
        if (
          !mountedRef.current ||
          effectiveHostIdRef.current !== hostId ||
          (frictionHostIdRef.current && frictionHostIdRef.current !== hostId)
        ) {
          return;
        }
        setFrictionRequest(null);
        setSelectedBulkIds((prev) => prev.filter((id) => !succeededIds.has(id)));
        const failedCount = batchTargets.length - succeededIds.size;
        setBanner(
          failedCount > 0
            ? {
                tone: "warn",
                text: `已批量弃用并停止 ${succeededIds.size}/${batchTargets.length} 项（${failedCount} 项失败：${firstError ?? "请重试"}）`,
              }
            : {
                tone: "info",
                text: `已批量弃用并停止 ${succeededIds.size} 项`,
              },
        );
        await loadHostWorkData(hostId);
        if (ledgerTabRef.current === "graph") void loadGraph(hostId);
        setDrawerRefreshSeq((n) => n + 1);
        setHomeRefreshSeq((n) => n + 1);
      } finally {
        if (mountedRef.current && effectiveHostIdRef.current === hostId) {
          setFrictionBusy(false);
        }
      }
      return;
    }

    const res = await bridge.performWorkAction(hostId, {
      workId: frictionRequest.work.id,
      action: frictionRequest.action,
      ...(frictionRequest.toStatus
        ? { toStatus: frictionRequest.toStatus }
        : {}),
      ...(typeof frictionRequest.commitInPlace === "boolean"
        ? { commitInPlace: frictionRequest.commitInPlace }
        : {}),
      ...(frictionRequest.commitPaths !== undefined
        ? { commitPaths: frictionRequest.commitPaths }
        : {}),
      ...(frictionRequest.commitMessage
        ? { commitMessage: frictionRequest.commitMessage }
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
    if (
      !mountedRef.current ||
      (frictionHostIdRef.current && frictionHostIdRef.current !== hostId)
    ) {
      return;
    }
    setFrictionBusy(false);
    if (!res.ok) {
      setFrictionError(res.error ?? "执行确认操作失败");
      return;
    }
    const confirmedWorkId = frictionRequest.work.id;
    setFrictionRequest(null);
    setSelectedBulkIds((prev) => prev.filter((id) => id !== confirmedWorkId));
    const intRes = res.result?.integrationResult;
    const bannerText = intRes?.message ?? "已完成确认操作";
    setBanner({
      tone:
        intRes?.outcome === "awaiting_landing" || intRes?.outcome === "merge_conflict"
          ? "warn"
          : "info",
      text: bannerText,
    });
    await loadHostWorkData(hostId);
    if (ledgerTabRef.current === "graph") void loadGraph(hostId);
    setDrawerRefreshSeq((n) => n + 1);
    setHomeRefreshSeq((n) => n + 1);
  };

  const handleQuickWorkAction = useCallback(
    async (req: WorkActionRequest): Promise<WorkActionResponse | boolean> => {
      const hostId = effectiveHostIdRef.current;
      const workId = req.workId;
      if (!hostId || !workId || !bridge.performWorkAction) return false;
      setBusyWorkId(workId);
      setBanner(null);
      try {
        const res = await bridge.performWorkAction(hostId, req);
        if (!mountedRef.current || effectiveHostIdRef.current !== hostId) {
          return false;
        }
        if (!res.ok) {
          const targetWork = worksById.get(workId);
          if (
            res.code === "INTENTIONAL_FRICTION_REQUIRED" &&
            targetWork &&
            (req.action === "approve" ||
              req.action === "land_integration" ||
              req.action === "compost" ||
              req.action === "supersede" ||
              req.action === "resolve_conflict")
          ) {
            handleRequestFriction(req.action, targetWork, cardsByWorkId[workId], {
              ...(req.resolution ? { resolution: req.resolution } : {}),
              ...(req.toStatus ? { toStatus: req.toStatus } : {}),
              ...(typeof req.commitInPlace === "boolean"
                ? { commitInPlace: req.commitInPlace }
                : {}),
              ...(req.commitPaths !== undefined
                ? { commitPaths: req.commitPaths }
                : {}),
              ...(req.commitMessage ? { commitMessage: req.commitMessage } : {}),
              explicitChecklist: res.requiredChecklist,
              reason: req.reason,
            });
            return false;
          }
          setBanner({
            tone: "error",
            text: res.error ?? "操作失败，请稍后重试",
          });
          return false;
        }
        const intRes = res.result?.integrationResult;
        if (intRes?.message) {
          setBanner({
            tone:
              intRes.outcome === "awaiting_landing" ||
              intRes.outcome === "merge_conflict"
                ? "warn"
                : "info",
            text: intRes.message,
          });
        }
        await loadHostWorkData(hostId);
        if (ledgerTabRef.current === "graph") void loadGraph(hostId);
        setDrawerRefreshSeq((n) => n + 1);
        setHomeRefreshSeq((n) => n + 1);
        return res.result ?? true;
      } finally {
        if (mountedRef.current && effectiveHostIdRef.current === hostId) {
          setBusyWorkId(null);
        }
      }
    },
    [
      bridge,
      cardsByWorkId,
      handleRequestFriction,
      loadGraph,
      loadHostWorkData,
      worksById,
    ],
  );

  const handleDispatchFromWork = useCallback(
    async (
      work: WorkRecordDto,
      cwdHint?: string,
      opts?: WorkHandoffDispatchOptions,
    ) => {
      if (onDispatchWork) {
        await onDispatchWork(work, cwdHint, opts);
        return;
      }
      const hostId = effectiveHostIdRef.current;
      if (!hostId || !bridge.dispatchWork) {
        setBanner({ tone: "warn", text: "当前节点暂不支持后台派发执行" });
        return;
      }
      const targetCwd =
        opts?.cwd?.trim() || cwdHint?.trim() || resolveWorkCwd(work);
      if (!targetCwd) {
        setBanner({
          tone: "warn",
          text: `请先为「${work.title}」挂载或绑定工作区目录后再移交执行`,
        });
        return;
      }
      const targetRoleId = opts?.roleId ?? "orchestrator";
      const hostWsEntries =
        snapshot.hosts.find((h) => h.id === hostId)?.workspaceEntries ?? [];
      const matchedDispatchWs = hostWsEntries.find((ws) =>
        sameWorkspacePath(ws.cwd, targetCwd),
      );
      const bridgeNodeMount = bridgeNodeByWorkId.get(work.id)?.mount;
      const hasExplicitIsolation =
        opts?.isolation !== undefined || opts?.createWorktree !== undefined;
      let isolationPatch: {
        readonly isolation?: "isolated" | "in_place";
        readonly createWorktree?: boolean;
      } = {};
      if (targetRoleId === "orchestrator") {
        if (hasExplicitIsolation) {
          const useIsolated =
            opts?.isolation === "isolated" || opts?.createWorktree === true;
          isolationPatch = {
            isolation: useIsolated ? "isolated" : "in_place",
            createWorktree: useIsolated,
          };
        } else if (
          matchedDispatchWs?.isGitRepo !== undefined ||
          bridgeNodeMount?.driver !== undefined
        ) {
          const targetSupportsIso =
            matchedDispatchWs?.isGitRepo !== undefined
              ? matchedDispatchWs.isGitRepo === true
              : bridgeNodeMount?.driver === "git";
          const useIsolated = resolveDefaultIsolateChecked(
            work,
            targetSupportsIso,
          );
          isolationPatch = {
            isolation: useIsolated ? "isolated" : "in_place",
            createWorktree: useIsolated,
          };
        } else if (work.traits?.preferredIsolation === "in_place") {
          isolationPatch = {
            isolation: "in_place",
            createWorktree: false,
          };
        }
      }
      const dispatchProjectKey =
        work.projectKey?.trim() || matchedDispatchWs?.project || undefined;
      setBusyWorkId(work.id);
      setBanner(null);
      try {
        const res = await bridge.dispatchWork(hostId, {
          workId: work.id,
          title: work.title,
          ...(dispatchProjectKey ? { projectKey: dispatchProjectKey } : {}),
          cwd: targetCwd,
          roleId: targetRoleId,
          ...isolationPatch,
          planFirst: targetRoleId === "planner",
          ...(opts?.handoffFromSessionId
            ? { handoffFromSessionId: opts.handoffFromSessionId }
            : {}),
          ...(opts?.handoffSummary
            ? { handoffSummary: opts.handoffSummary }
            : {}),
        });
        if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
        if (!res.ok) {
          setBanner({ tone: "error", text: res.error ?? "移交执行失败" });
          return;
        }
        const hostRoles = rolesCatalog ?? snapshot.rolesByNode?.[hostId];
        const roleLabel = formatWorkRoleLabel(targetRoleId, hostRoles);
        setBanner({
          tone: "info",
          text: `已将「${work.title}」移交「${roleLabel}」处理`,
        });
        await loadHostWorkData(hostId);
        if (ledgerTabRef.current === "graph") void loadGraph(hostId);
        setDrawerRefreshSeq((n) => n + 1);
        setHomeRefreshSeq((n) => n + 1);
        if (
          res.data?.sessionId &&
          opts?.openSessionAfterDispatch !== false
        ) {
          onSelectSession(res.data.sessionId, hostId);
        }
      } finally {
        if (mountedRef.current && effectiveHostIdRef.current === hostId) {
          setBusyWorkId(null);
        }
      }
    },
    [
      bridge,
      bridgeNodeByWorkId,
      loadGraph,
      loadHostWorkData,
      onDispatchWork,
      onSelectSession,
      resolveWorkCwd,
      rolesCatalog,
      snapshot.hosts,
      snapshot.rolesByNode,
    ],
  );

  const handleTriageWork = useCallback(
    async (req: WorkTriageRequest) => {
      const hostId = effectiveHostIdRef.current;
      if (!hostId || !bridge.triageWork || !req.workId) return;
      setBusyWorkId(req.workId);
      setBanner(null);
      try {
        const res = await bridge.triageWork(hostId, req);
        if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
        if (!res.ok) {
          setBanner({ tone: "error", text: res.error ?? "处理分拣建议失败" });
          return;
        }
        setBanner({ tone: "info", text: "已处理分拣建议" });
        await loadHostWorkData(hostId);
        if (ledgerTabRef.current === "graph") void loadGraph(hostId);
        setDrawerRefreshSeq((n) => n + 1);
        setHomeRefreshSeq((n) => n + 1);
      } finally {
        if (mountedRef.current && effectiveHostIdRef.current === hostId) {
          setBusyWorkId(null);
        }
      }
    },
    [bridge, loadGraph, loadHostWorkData],
  );

  const handleUpdateWork = useCallback(
    async (patch: {
      readonly workId: WorkId;
      readonly autonomy?: WorkAutonomyLevel;
      readonly traits?: Readonly<Record<string, unknown>>;
    }) => {
      const hostId = effectiveHostIdRef.current;
      if (!hostId || !bridge.updateWork) return;
      setBusyWorkId(patch.workId);
      try {
        const res = await bridge.updateWork(hostId, patch);
        if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
        if (!res.ok) {
          setBanner({ tone: "error", text: res.error ?? "更新事项失败" });
          return;
        }
        await loadHostWorkData(hostId);
        setDrawerRefreshSeq((n) => n + 1);
      } finally {
        if (mountedRef.current && effectiveHostIdRef.current === hostId) {
          setBusyWorkId(null);
        }
      }
    },
    [bridge, loadHostWorkData],
  );

  const handleInheritHeritage = useCallback(
    async (sourceWorkId: WorkId, targetWorkId: WorkId | "__new__") => {
      const hostId = effectiveHostIdRef.current;
      if (!hostId || !bridge.performWorkAction) return;
      const source = worksById.get(sourceWorkId);
      setBusyWorkId(sourceWorkId);
      setBanner(null);
      try {
        let resolvedTargetId: WorkId | null =
          targetWorkId === "__new__" ? null : targetWorkId;
        if (!resolvedTargetId) {
          if (!bridge.createWork) {
            setBanner({ tone: "error", text: "当前桥接不支持新建继承事项" });
            return;
          }
          const created = await bridge.createWork(hostId, {
            title: source ? `延续：${source.title}` : "复用历史经验的新事项",
            projectKey: source?.projectKey ?? null,
            skipDedup: true,
          });
          if (!mountedRef.current || effectiveHostIdRef.current !== hostId) {
            return;
          }
          if (!created.ok || !created.result?.work) {
            setBanner({
              tone: "error",
              text: created.error ?? "创建继承目标事项失败",
            });
            return;
          }
          resolvedTargetId = created.result.work.id;
        }
        const inheritRes = await bridge.performWorkAction(hostId, {
          workId: resolvedTargetId,
          action: "inherit",
          sourceWorkId,
        });
        if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
        if (!inheritRes.ok) {
          setBanner({
            tone: "error",
            text: inheritRes.error ?? "复用历史经验失败",
          });
          return;
        }
        setBanner({ tone: "info", text: "已将历史经验复用到目标事项" });
        await loadHostWorkData(hostId);
        if (ledgerTabRef.current === "graph") void loadGraph(hostId);
        selectInspectedWork(resolvedTargetId);
        setDrawerRefreshSeq((n) => n + 1);
      } finally {
        if (mountedRef.current && effectiveHostIdRef.current === hostId) {
          setBusyWorkId(null);
        }
      }
    },
    [bridge, loadGraph, loadHostWorkData, selectInspectedWork, worksById],
  );

  const handleMountWorkspace = async (
    workId: WorkId,
    op: "mount" | "unmount",
    opts?: {
      readonly driver?: WorkWorkspaceDriverKind;
      readonly rootPath?: string;
    },
  ) => {
    const hostId = effectiveHostIdRef.current;
    if (!hostId || !bridge.mountWorkWorkspace) return;
    const hostWsEntries =
      snapshot.hosts.find((h) => h.id === hostId)?.workspaceEntries ?? [];
    const cleanPath = opts?.rootPath?.trim() ?? "";
    const matchedWs =
      op === "mount" && cleanPath
        ? hostWsEntries.find((ws) => sameWorkspacePath(ws.cwd, cleanPath))
        : undefined;
    setBusyWorkId(workId);
    try {
      const res = await bridge.mountWorkWorkspace(hostId, {
        workId,
        op,
        ...(opts?.driver ? { driver: opts.driver } : {}),
        ...(cleanPath ? { rootPath: cleanPath } : {}),
        ...(op === "mount" && matchedWs?.project
          ? { projectKey: matchedWs.project }
          : {}),
      });
      if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
      if (!res.ok) {
        setBanner({
          tone: "error",
          text:
            res.error ??
            (op === "unmount" ? "取消目录关联失败" : "关联工作目录失败"),
        });
        return;
      }
      if (op === "mount") {
        const mountedRootPath = res.result?.mount?.rootPath?.trim() || cleanPath;
        const alreadyRegistered =
          Boolean(matchedWs) ||
          (mountedRootPath
            ? hostWsEntries.some((ws) => sameWorkspacePath(ws.cwd, mountedRootPath))
            : true);
        if (
          !alreadyRegistered &&
          mountedRootPath &&
          typeof bridge.createWorkspace === "function"
        ) {
          await bridge.createWorkspace(hostId, mountedRootPath).catch(() => null);
        }
      }
      if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
      await loadHostWorkData(hostId);
      if (ledgerTabRef.current === "graph") void loadGraph(hostId);
      setDrawerRefreshSeq((n) => n + 1);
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
    if (actionId === "open_session") {
      if (item.source.sessionId && onSelectSession) {
        onSelectSession(item.source.sessionId, hostId ?? undefined);
      } else if (workId) {
        selectInspectedWork(workId);
      }
      return;
    }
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

    if (isConflict) {
      const req: WorkActionRequest = {
        workId,
        action: "resolve_conflict",
        resolution: resolution ?? "supersede_peer",
        ...(item.payload.kind === "compare" && item.payload.peerWorkId
          ? { targetWorkId: item.payload.peerWorkId }
          : {}),
        ...(note ? { reason: note } : {}),
      };
      await handleQuickWorkAction(req);
      return;
    }

    const whitelistedAction =
      actionId === "approve"
        ? "approve"
        : actionId === "redirect"
          ? "redirect"
          : actionId === "defer"
            ? "defer"
            : actionId === "reopen"
              ? "reopen"
              : null;
    if (!whitelistedAction) return;

    const req: WorkActionRequest = {
      workId,
      action: whitelistedAction,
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
    answers?: readonly FormattedSemanticQuestionAnswer[],
  ) => {
    const hostId = effectiveHostIdRef.current;
    const target: PendingInteractionTarget = {
      ...(sessionId ? { sessionId } : {}),
      ...(hostId ? { nodeId: hostId } : {}),
      ...(answers && answers.length > 0 ? { answers } : {}),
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
        setLensError(res.error ?? "生成改进建议失败");
      } else {
        await loadLens(hostId, "evolution");
      }
    } finally {
      if (mountedRef.current && effectiveHostIdRef.current === hostId) {
        setEvolving(false);
      }
    }
  };

  const handleGraphViewportChange = useCallback(
    (next: WorkDagViewport) => {
      updateViewportMemory((prev) => ({
        ...prev,
        panX: next.panX,
        panY: next.panY,
        zoom: next.zoom,
      }));
    },
    [updateViewportMemory],
  );

  const handleHighlightWorksFromLens = useCallback(
    (workIds: readonly WorkId[], label: string) => {
      setLocalHighlightLabel(label);
      updateViewportMemory((prev) => ({
        ...prev,
        projectFilter: "",
        highlightedNodeIds: [...workIds],
        selectedNodeId: null,
      }));
      setLedgerTab("graph");
    },
    [setLedgerTab, updateViewportMemory],
  );

  const handleClearHighlight = useCallback(() => {
    setLocalHighlightLabel(null);
    updateViewportMemory((prev) => ({
      ...prev,
      highlightedNodeIds: undefined,
    }));
    onClearGraphHighlight?.();
  }, [onClearGraphHighlight, updateViewportMemory]);

  // Bulk selection helpers
  const toggleBulkSelect = useCallback((id: WorkId) => {
    setSelectedBulkIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  }, []);

  const handleBulkApprove = async () => {
    const hostId = effectiveHostIdRef.current;
    if (!hostId || !bridge.performWorkAction || bulkBusy) return;
    const reviewWorks = selectedBulkIds
      .map((id) => worksById.get(id))
      .filter((w): w is WorkRecordDto => Boolean(w && w.status === "review"));
    if (reviewWorks.length === 0) {
      setBanner({ tone: "warn", text: "所选事项中没有处于「待确认」状态的项" });
      return;
    }
    const eligibleWorks: WorkRecordDto[] = [];
    const skippedHighRiskIds = new Set<WorkId>();
    const skippedInPlaceAwaitingIds = new Set<WorkId>();
    for (const w of reviewWorks) {
      if (resolveWorkInPlaceAwaitingState(w)) {
        skippedInPlaceAwaitingIds.add(w.id);
      } else if (isFrictionGatedReviewCard(getCardForWork(w), w)) {
        skippedHighRiskIds.add(w.id);
      } else {
        eligibleWorks.push(w);
      }
    }
    if (eligibleWorks.length === 0) {
      const skipReasons: string[] = [];
      if (skippedInPlaceAwaitingIds.size > 0) {
        skipReasons.push(`${skippedInPlaceAwaitingIds.size} 项待确认原地提交事项`);
      }
      if (skippedHighRiskIds.size > 0) {
        skipReasons.push(`${skippedHighRiskIds.size} 项高风险或不可逆事项`);
      }
      setBanner({
        tone: "warn",
        text: `已跳过 ${skipReasons.join("、")}，请逐项打开抽屉完成确认`,
      });
      return;
    }
    setBulkBusy(true);
    const approvedIds = new Set<WorkId>();
    let runtimeFrictionSkipped = 0;
    let runtimeInPlaceSkipped = 0;
    try {
      for (const w of eligibleWorks) {
        if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
        const res = await bridge.performWorkAction(hostId, {
          workId: w.id,
          action: "approve",
        });
        if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
        if (res.ok) {
          if (res.result?.integrationResult?.outcome === "awaiting_landing") {
            runtimeInPlaceSkipped += 1;
          } else {
            approvedIds.add(w.id);
          }
        } else if (res.code === "INTENTIONAL_FRICTION_REQUIRED") {
          runtimeFrictionSkipped += 1;
        } else if (res.code === "IN_PLACE_COMMIT_CONFIRMATION_REQUIRED") {
          runtimeInPlaceSkipped += 1;
        }
      }
      if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
      const totalHighRiskSkipped = skippedHighRiskIds.size + runtimeFrictionSkipped;
      const totalInPlaceSkipped = skippedInPlaceAwaitingIds.size + runtimeInPlaceSkipped;
      const totalSkipped = totalHighRiskSkipped + totalInPlaceSkipped;
      setSelectedBulkIds((prev) => prev.filter((id) => !approvedIds.has(id)));
      const skipParts: string[] = [];
      if (totalInPlaceSkipped > 0) {
        skipParts.push(`${totalInPlaceSkipped} 项待确认原地提交事项`);
      }
      if (totalHighRiskSkipped > 0) {
        skipParts.push(`${totalHighRiskSkipped} 项高风险/不可逆事项`);
      }
      setBanner(
        totalSkipped > 0
          ? {
              tone: "warn",
              text: `已批量批准 ${approvedIds.size}/${eligibleWorks.length} 项；已跳过 ${skipParts.join("、")}，需逐项打开抽屉确认`,
            }
          : {
              tone: "info",
              text: `已批量批准 ${approvedIds.size}/${eligibleWorks.length} 项`,
            },
      );
      await loadHostWorkData(hostId);
      if (
        mountedRef.current &&
        effectiveHostIdRef.current === hostId &&
        ledgerTabRef.current === "graph"
      ) {
        void loadGraph(hostId);
      }
      if (mountedRef.current && effectiveHostIdRef.current === hostId) {
        setDrawerRefreshSeq((n) => n + 1);
      }
    } finally {
      if (mountedRef.current && effectiveHostIdRef.current === hostId) {
        setBulkBusy(false);
      }
    }
  };

  const handleBulkPause = async () => {
    const hostId = effectiveHostIdRef.current;
    if (!hostId || !bridge.performWorkAction || bulkBusy) return;
    const activeIds = selectedBulkIds.filter(
      (id) => worksById.get(id)?.status === "active",
    );
    if (activeIds.length === 0) {
      setBanner({ tone: "warn", text: "所选事项中没有处于「进行中」的项" });
      return;
    }
    setBulkBusy(true);
    const pausedIds = new Set<WorkId>();
    try {
      for (const id of activeIds) {
        if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
        const res = await bridge.performWorkAction(hostId, {
          workId: id,
          action: "transition",
          toStatus: "ready",
          reason: "批量暂停，退回就绪队列",
        });
        if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
        if (res.ok) pausedIds.add(id);
      }
      if (!mountedRef.current || effectiveHostIdRef.current !== hostId) return;
      setSelectedBulkIds((prev) => prev.filter((id) => !pausedIds.has(id)));
      setBanner({
        tone: "info",
        text: `已批量暂停 ${pausedIds.size}/${activeIds.length} 项`,
      });
      await loadHostWorkData(hostId);
      if (
        mountedRef.current &&
        effectiveHostIdRef.current === hostId &&
        ledgerTabRef.current === "graph"
      ) {
        void loadGraph(hostId);
      }
      if (mountedRef.current && effectiveHostIdRef.current === hostId) {
        setDrawerRefreshSeq((n) => n + 1);
      }
    } finally {
      if (mountedRef.current && effectiveHostIdRef.current === hostId) {
        setBulkBusy(false);
      }
    }
  };

  const handleBulkCompost = () => {
    const hostId = effectiveHostIdRef.current;
    if (!hostId || !bridge.performWorkAction || bulkBusy) return;
    const targets = selectedBulkIds
      .map((id) => worksById.get(id))
      .filter((w): w is WorkRecordDto => Boolean(w && w.status !== "composted"));
    if (targets.length === 0) {
      setBanner({ tone: "warn", text: "所选事项中没有可弃用的项" });
      return;
    }
    if (targets.length === 1) {
      const target = targets[0]!;
      handleRequestFriction("compost", target, getCardForWork(target));
      return;
    }
    frictionHostIdRef.current = hostId;
    setFrictionError(null);
    setFrictionRequest({
      action: "compost",
      work: targets[0]!,
      batchWorks: targets,
      reason: "批量弃用并强停",
    });
  };

  // IME-safe, focus-region-safe, overlay/editor/terminal-safe keyboard triage for List view (j / k / x / a / Enter)
  const kbActiveRegion = kb?.activeRegion;
  const kbHasOverlay = kb?.hasOverlay ?? false;
  const kbShortcutSheetOpen = kb?.shortcutSheetOpen ?? false;
  const kbQuickSummonOpen = kb?.quickSummonOpen ?? false;
  const kbPendingChord = kb?.pendingChord ?? null;

  useEffect(() => {
    if (
      selectedWorkId ||
      ledgerTab !== "list" ||
      flatVisibleListWorks.length === 0 ||
      frictionRequest ||
      kbActiveRegion !== "stream" ||
      kbHasOverlay ||
      kbShortcutSheetOpen ||
      kbQuickSummonOpen ||
      Boolean(kbPendingChord)
    ) {
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.isComposing || e.keyCode === 229) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const activeEl = document.activeElement;
      if (
        activeEl &&
        (activeEl.tagName === "INPUT" ||
          activeEl.tagName === "TEXTAREA" ||
          activeEl.tagName === "SELECT" ||
          (activeEl as HTMLElement).isContentEditable ||
          Boolean(
            activeEl.closest?.(
              '.cm-editor, .xterm, .popover-menu, .session-context-menu, .work-stage-more-menu, .work-split-menu-pop, [contenteditable="true"], [role="dialog"], [role="menu"]',
            ),
          ))
      ) {
        return;
      }
      const focusedRegion = activeEl
        ?.closest?.("[data-focus-region]")
        ?.getAttribute("data-focus-region");
      if (focusedRegion && focusedRegion !== "stream") {
        return;
      }
      if (
        document.querySelector(
          ".modal-backdrop, .cmdk-modal, .work-modal-backdrop, .quick-summon-bar, .popover-menu, .session-context-menu, .work-stage-more-menu, .work-split-menu-pop",
        )
      ) {
        return;
      }

      const curIdx = inspectedWorkId
        ? flatVisibleListWorks.findIndex((w) => w.id === inspectedWorkId)
        : -1;

      if (e.key === "j") {
        e.preventDefault();
        const nextIdx =
          curIdx < 0
            ? 0
            : Math.min(flatVisibleListWorks.length - 1, curIdx + 1);
        const nextWork = flatVisibleListWorks[nextIdx];
        if (nextWork) selectInspectedWork(nextWork.id);
        return;
      }
      if (e.key === "k") {
        e.preventDefault();
        const nextIdx = curIdx <= 0 ? 0 : curIdx - 1;
        const nextWork = flatVisibleListWorks[nextIdx];
        if (nextWork) selectInspectedWork(nextWork.id);
        return;
      }
      if (e.key === "x" && curIdx >= 0) {
        e.preventDefault();
        const curWork = flatVisibleListWorks[curIdx];
        if (curWork) toggleBulkSelect(curWork.id);
        return;
      }
      if (e.key === "a" && curIdx >= 0) {
        const curWork = flatVisibleListWorks[curIdx];
        if (curWork && curWork.status === "review") {
          e.preventDefault();
          if (resolveWorkInPlaceAwaitingState(curWork)) {
            selectInspectedWork(curWork.id);
            setBanner({
              tone: "warn",
              text: "该原地工作区事项存在待确认的未提交改动，请在抽屉中勾选提交清单或选择不提交",
            });
            return;
          }
          const card = getCardForWork(curWork);
          if (isFrictionGatedReviewCard(card, curWork)) {
            const isConflict = card.kind === "conflict";
            handleRequestFriction(
              isConflict ? "resolve_conflict" : "approve",
              curWork,
              card,
              isConflict ? { resolution: "supersede_peer" } : undefined,
            );
          } else {
            const actionHostId = effectiveHostIdRef.current;
            const nextCandidate =
              flatVisibleListWorks[curIdx + 1] ??
              flatVisibleListWorks[curIdx - 1] ??
              null;
            void handleQuickWorkAction({
              workId: curWork.id,
              action: "approve",
            }).then((succeeded) => {
              if (
                succeeded &&
                nextCandidate &&
                mountedRef.current &&
                effectiveHostIdRef.current === actionHostId
              ) {
                selectInspectedWork(nextCandidate.id);
              }
            });
          }
        }
        return;
      }
      if (e.key === "Enter" && curIdx >= 0) {
        // Avoid intercepting Enter when focus is explicitly on a button
        if (activeEl && activeEl.tagName === "BUTTON") return;
        const curWork = flatVisibleListWorks[curIdx];
        if (curWork) {
          e.preventDefault();
          onSelectWorkId(curWork.id, effectiveHostIdRef.current);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    flatVisibleListWorks,
    frictionRequest,
    getCardForWork,
    handleQuickWorkAction,
    handleRequestFriction,
    inspectedWorkId,
    kbActiveRegion,
    kbHasOverlay,
    kbPendingChord,
    kbQuickSummonOpen,
    kbShortcutSheetOpen,
    ledgerTab,
    onSelectWorkId,
    selectInspectedWork,
    selectedWorkId,
    toggleBulkSelect,
  ]);

  const hostSelectOptions = useMemo(
    () =>
      snapshot.hosts.map((h) => ({
        value: h.id,
        label: `${h.name}${h.status === "offline" ? " (离线)" : ""}`,
      })),
    [snapshot.hosts],
  );

  const renderLedgerHeader = () => (
    <header
      className="work-header ledger-header"
      data-testid="work-ledger-header"
    >
      <div className="work-header-left">
        <Compass size={15} className="work-head-icon" aria-hidden="true" />
        <h2 className="work-head-title">全局总览</h2>
        {snapshot.hosts.length > 1 && (
          <div className="work-host-switcher">
            {activeHost && !activeHost.isLocal && (
              <Server
                size={12}
                className="work-remote-icon"
                aria-hidden="true"
              />
            )}
            <MetisSelect
              size="xs"
              className="work-host-select"
              ariaLabel="选择主机节点"
              value={effectiveHostId}
              options={hostSelectOptions}
              onChange={(nextHostId) => handleSelectHost(nextHostId)}
              testId="work-host-selector"
            />
          </div>
        )}
      </div>

      <div className="work-header-right">
        {!isOffline &&
          !isUnsupported &&
          !isHydrating &&
          !isError &&
          autopilotSupported &&
          autopilot &&
          (() => {
            const pill = resolveAutopilotPillState(autopilot, allKnownWorks);
            return (
              <button
                type="button"
                className={`ledger-autopilot-pill is-${pill.tone}`}
                disabled={autopilotBusy}
                onClick={() => void handleToggleAutopilot()}
                title={pill.title}
                data-autopilot-state={pill.tone}
                data-testid="ledger-autopilot-toggle"
              >
                <span className="ledger-autopilot-dot" aria-hidden="true" />
                <span>{pill.label}</span>
              </button>
            );
          })()}

        {!isOffline && !isUnsupported && !isHydrating && !isError && (
          <div className="segmented-mini" role="tablist" aria-label="全局总览视图">
            <button
              type="button"
              role="tab"
              aria-selected={ledgerTab === "list"}
              className={ledgerTab === "list" ? "active" : ""}
              onClick={() => setLedgerTab("list")}
              data-testid="ledger-tab-list"
            >
              <List size={12} aria-hidden="true" />
              <span>列表</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={ledgerTab === "board"}
              className={ledgerTab === "board" ? "active" : ""}
              onClick={() => setLedgerTab("board")}
              data-testid="ledger-tab-board"
            >
              <Columns3 size={12} aria-hidden="true" />
              <span>看板</span>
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
              <span>图谱</span>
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

        <button
          type="button"
          className="work-icon-btn"
          disabled={refreshing || isOffline}
          onClick={() => {
            void loadHostWorkData(effectiveHostId);
            if (ledgerTabRef.current === "graph") void loadGraph(effectiveHostId);
            void loadAutopilot(effectiveHostId);
          }}
          aria-label="刷新全局总览"
          title="刷新"
          data-testid="ledger-refresh-btn"
        >
          <RefreshCw size={13} className={refreshing ? "spin" : ""} />
        </button>
      </div>
    </header>
  );

  const renderUnifiedFacetBar = () => (
    <div className="ledger-facet-bar" data-testid="ledger-filter-bar">
      <div
        className="ledger-project-facets"
        role="group"
        aria-label="按项目筛选"
      >
        <button
          type="button"
          className={`ledger-facet-btn${!projectFilter ? " is-active" : ""}`}
          onClick={() =>
            updateViewportMemory((prev) => ({
              ...prev,
              projectFilter: "",
            }))
          }
          data-testid="ledger-facet-all"
        >
          <span>全部</span>
          <span className="ledger-facet-count tnum">
            {activeNonTerminalCount}
          </span>
        </button>
        {allProjects.map((proj) => (
          <button
            key={proj}
            type="button"
            className={`ledger-facet-btn${
              projectFilter.toLowerCase() === proj.toLowerCase()
                ? " is-active"
                : ""
            }`}
            onClick={() =>
              updateViewportMemory((prev) => ({
                ...prev,
                projectFilter:
                  prev.projectFilter.toLowerCase() === proj.toLowerCase()
                    ? ""
                    : proj,
              }))
            }
            data-testid={`ledger-facet-project-${proj}`}
          >
            <span>{proj}</span>
            <span className="ledger-facet-count tnum">
              {projectCounts.get(proj) ?? 0}
            </span>
          </button>
        ))}
      </div>

      <div className="ledger-search-wrap">
        <Search size={12} className="ledger-search-icon" aria-hidden="true" />
        <input
          type="text"
          className="ledger-search-input"
          placeholder="筛选事项标题、项目或说明…"
          aria-label="筛选事项"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          data-testid="ledger-search-input"
        />
        {searchQuery && (
          <button
            type="button"
            className="ledger-search-clear"
            onClick={() => setSearchQuery("")}
            aria-label="清除搜索"
          >
            <X size={11} />
          </button>
        )}
      </div>
    </div>
  );

  const renderQuickCaptureBar = () => (
    <section className="bridge-quick-capture" data-testid="work-quick-capture">
      <Plus size={14} className="work-quick-icon" aria-hidden="true" />
      <input
        ref={quickInputRef}
        type="text"
        className="work-quick-input"
        placeholder="记一个新想法或任务目标，回车快速入库…"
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
  );

  const renderZeroWorksOnboarding = () => (
    <section
      className={`bridge-section ${
        visiblePending.length === 0 ? "bridge-zero-works-panel" : ""
      }`}
      data-testid={
        visiblePending.length === 0
          ? "work-empty-state"
          : "bridge-zero-works-live"
      }
    >
      {visiblePending.length === 0 && (
        <div className="bridge-zero-works-intro">
          <div className="bridge-zero-works-icon" aria-hidden="true">
            <Compass size={16} />
          </div>
          <div className="bridge-zero-works-copy">
            <div className="bridge-zero-works-title">还没有记录中的事项</div>
            <div className="bridge-zero-works-desc">
              在上方记下第一个想法，或把已有独立对话转为事项以追踪因果依赖与进度。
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
              <h3 className="bridge-section-title">独立对话（可转为事项追踪）</h3>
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
                  onClick={() => onSelectSession(s.id, s.hostId)}
                >
                  <span
                    className={`bridge-session-dot is-${s.status}`}
                    aria-hidden="true"
                  />
                  <span className="bridge-unbound-session-title">{s.title}</span>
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
                    onClick={() => onSelectSession(s.id, s.hostId)}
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
                      {promotingSessionId === s.id ? "转换中…" : "转为事项"}
                    </span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );

  const renderListRow = (work: WorkRecordDto) => {
    const isInspected = inspectedWorkId === work.id;
    const isChecked = selectedBulkIds.includes(work.id);
    const bn = bridgeNodeByWorkId.get(work.id);
    const card = getCardForWork(work);
    const pendingCount = pendingByWorkId.get(work.id)?.length ?? 0;
    const liveState = work.liveExecution?.state;
    const inPlaceAwaiting = resolveWorkInPlaceAwaitingState(work);
    const conflictInfo = resolveWorkIntegrationConflictInfo(work);
    const signalText =
      card.kind === "conflict"
        ? "方案分歧"
        : inPlaceAwaiting
          ? inPlaceAwaiting.autoPassedByReview === true
            ? "审查已过 · 待提交"
            : "待确认提交"
          : pendingCount > 0
            ? `${pendingCount} 项待拍板`
            : liveState === "merge_conflict" &&
                conflictInfo?.kind === "contract_drift_failed"
              ? "契约校验未通过"
              : liveState === "merge_conflict" &&
                  conflictInfo?.kind === "fast_forward_failed"
                ? "快进合入受阻"
                : liveState && liveState !== "idle" && liveState !== "awaiting_human"
                  ? WORK_LIVE_EXECUTION_LABEL[liveState]
                  : formatRelativeIso(work.updatedAt);

    const subtaskTotal = bn?.subtaskProgress.total ?? 0;
    const subtaskDone = bn?.subtaskProgress.done ?? 0;
    const rowBoundSessions = hostSessions.filter(
      (s) => bridgeData.sessionBindings[s.id] === work.id,
    );
    const worktreeCtx = resolveWorkWorktreeContext({
      nodeId: effectiveHostId,
      work,
      boundSessions: rowBoundSessions,
      gitStatusByCwd: snapshot.gitStatusByCwd,
      worktreesByRepo: snapshot.worktreesByRepo,
    });

    return (
      <div
        key={work.id}
        className={`ledger-list-row status-${work.status}${
          isInspected ? " is-inspected" : ""
        }${isChecked ? " is-checked" : ""}`}
        data-testid={`ledger-list-row-${work.id}`}
        data-work-id={work.id}
      >
        <MetisCheckbox
          className="ledger-row-checkbox"
          checked={isChecked}
          ariaLabel={`选择事项 ${work.title}`}
          onChange={() => toggleBulkSelect(work.id)}
          testId={`ledger-row-check-${work.id}`}
        />

        <button
          type="button"
          className="ledger-row-main"
          onClick={() => selectInspectedWork(work.id)}
          onDoubleClick={() => onSelectWorkId(work.id, effectiveHostId)}
        >
          <WorkStatusMark status={work.status} size={12} decorative />
          <span className="ledger-row-title" title={work.title}>
            {work.title}
          </span>
          {subtaskTotal > 0 && (
            <span className="ledger-row-subtask mono tnum">
              {subtaskDone}/{subtaskTotal}
            </span>
          )}
          {worktreeCtx && (
            <span
              className="work-micro-tag work-worktree-chip mono"
              title={`隔离 Worktree: ${worktreeCtx.worktreePath}`}
              data-testid={`ledger-row-worktree-${work.id}`}
            >
              <GitFork size={10} aria-hidden="true" />
              <span>{worktreeCtx.branchName}</span>
            </span>
          )}
        </button>

        <div className="ledger-row-meta">
          <MicroStageRail status={work.status} />
          <span className="ledger-row-project mono">
            {work.projectKey || "未绑定"}
          </span>
          <span
            className={`ledger-row-signal mono tnum${
              card.kind === "conflict" || work.status === "blocked"
                ? " is-danger"
                : inPlaceAwaiting || pendingCount > 0 || work.status === "review"
                  ? " is-review"
                  : ""
            }`}
            data-testid={
              inPlaceAwaiting ? `ledger-row-inplace-awaiting-${work.id}` : undefined
            }
          >
            {signalText}
          </span>
        </div>

        <div className="ledger-row-hover-actions">
          {work.status === "review" &&
            (inPlaceAwaiting ? (
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-primary"
                disabled={busyWorkId === work.id}
                onClick={(e) => {
                  e.stopPropagation();
                  selectInspectedWork(work.id);
                }}
                data-testid={`ledger-quick-inplace-confirm-${work.id}`}
              >
                <Check size={11} aria-hidden="true" />
                <span>去确认提交</span>
              </button>
            ) : (
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-primary"
                disabled={busyWorkId === work.id}
                onClick={(e) => {
                  e.stopPropagation();
                  if (isFrictionGatedReviewCard(card, work)) {
                    const isConflict = card.kind === "conflict";
                    handleRequestFriction(
                      isConflict ? "resolve_conflict" : "approve",
                      work,
                      card,
                      isConflict ? { resolution: "supersede_peer" } : undefined,
                    );
                  } else {
                    void handleQuickWorkAction({
                      workId: work.id,
                      action: "approve",
                    });
                  }
                }}
                data-testid={`ledger-quick-approve-${work.id}`}
              >
                <Check size={11} aria-hidden="true" />
                <span>批准</span>
              </button>
            ))}
          {work.status === "ready" && bridge.dispatchWork && (
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-secondary"
              disabled={busyWorkId === work.id}
              onClick={(e) => {
                e.stopPropagation();
                void handleDispatchFromWork(work);
              }}
              data-testid={`ledger-quick-dispatch-${work.id}`}
            >
              <Play size={10} aria-hidden="true" />
              <span>派发</span>
            </button>
          )}
          {work.status === "blocked" && (
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-secondary"
              disabled={busyWorkId === work.id}
              onClick={(e) => {
                e.stopPropagation();
                void handleQuickWorkAction({
                  workId: work.id,
                  action: "override_block",
                });
              }}
            >
              忽略阻塞
            </button>
          )}
          <button
            type="button"
            className="work-btn work-btn-xs work-btn-ghost"
            onClick={(e) => {
              e.stopPropagation();
              onSelectWorkId(work.id, effectiveHostId);
            }}
          >
            主页
          </button>
        </div>
      </div>
    );
  };

  const renderListView = () => (
    <div className="ledger-list-view" data-testid="ledger-list-view">
      {renderQuickCaptureBar()}

      {!hasAnyWorks ? (
        <>
          {visiblePending.length > 0 && (
            <section
              className="bridge-section"
              data-testid="bridge-pending-section"
              data-decision-queue="true"
            >
              <div className="bridge-section-head">
                <div className="bridge-section-title-group">
                  <h3 className="bridge-section-title">待拍板</h3>
                  <span className="bridge-count-pill is-attention tnum">
                    {visiblePending.length}
                  </span>
                </div>
              </div>
              <div className="bridge-pending-list">
                {visiblePending.map((item) => (
                  <PendingEnvelopeCard
                    key={item.id}
                    item={item}
                    onOpenWork={(id) => selectInspectedWork(id)}
                    onOpenSession={(sid) =>
                      onSelectSession(sid, effectiveHostId)
                    }
                    onOpenSubagent={(sid) =>
                      (onOpenSubagent ?? onSelectSession)(sid, effectiveHostId)
                    }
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
                        prev.includes(entry.id) ? prev : [...prev, entry.id],
                      )
                    }
                    onOpenFile={onOpenFile}
                  />
                ))}
              </div>
            </section>
          )}
          {renderZeroWorksOnboarding()}
        </>
      ) : (
        <>
          {/* Group 1: Needs Your Decision */}
          {(listGroups.needsDecision.length > 0 ||
            unboundPending.length > 0) && (
            <section
              className="ledger-group is-urgent"
              data-testid="ledger-group-decision"
            >
              <div className="ledger-group-head">
                <div className="ledger-group-title-wrap">
                  <h3 className="ledger-group-title">需要你拍板</h3>
                  <span className="bridge-count-pill is-attention tnum">
                    {listGroups.needsDecision.length + unboundPending.length}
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

              {unboundPending.length > 0 && (
                <div
                  className="ledger-unbound-pending"
                  data-decision-queue="true"
                >
                  {unboundPending.map((item) => (
                    <PendingEnvelopeCard
                      key={item.id}
                      item={item}
                      onOpenWork={(id) => selectInspectedWork(id)}
                      onOpenSession={(sid) =>
                        onSelectSession(sid, effectiveHostId)
                      }
                      onOpenSubagent={(sid) =>
                        (onOpenSubagent ?? onSelectSession)(
                          sid,
                          effectiveHostId,
                        )
                      }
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
                          prev.includes(entry.id) ? prev : [...prev, entry.id],
                        )
                      }
                      onOpenFile={onOpenFile}
                    />
                  ))}
                </div>
              )}

              <div className="ledger-list-rows">
                {listGroups.needsDecision.map(renderListRow)}
              </div>
            </section>
          )}

          {/* Group 2: System Active / Running (foldable to 1-line summary) */}
          {listGroups.running.length > 0 && (
            <section
              className="ledger-group"
              data-testid="ledger-group-running"
            >
              <div className="ledger-group-head">
                <div className="ledger-group-title-wrap">
                  <h3 className="ledger-group-title">系统推进中</h3>
                  <span className="work-count-chip tnum">
                    {listGroups.running.length}
                  </span>
                </div>
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-ghost"
                  onClick={() => setFoldRunning((v) => !v)}
                  data-testid="ledger-fold-running-toggle"
                >
                  {foldRunning ? "展开列表" : "折为 1 行摘要"}
                </button>
              </div>
              {foldRunning ? (
                <button
                  type="button"
                  className="ledger-running-folded-strip"
                  onClick={() => setFoldRunning(false)}
                  data-testid="ledger-running-folded-summary"
                >
                  <WorkStatusMark status="active" size={11} decorative />
                  <span>
                    {listGroups.running.length} 项后台推进中：
                    {listGroups.running
                      .slice(0, 3)
                      .map((w) => w.title)
                      .join(" · ")}
                    {listGroups.running.length > 3 ? " …" : ""}
                  </span>
                </button>
              ) : (
                <div className="ledger-list-rows">
                  {listGroups.running.map(renderListRow)}
                </div>
              )}
            </section>
          )}

          {/* Group 3: Shaping & Ready Queue */}
          {listGroups.queue.length > 0 && (
            <section className="ledger-group" data-testid="ledger-group-queue">
              <div className="ledger-group-head">
                <div className="ledger-group-title-wrap">
                  <h3 className="ledger-group-title">立项与就绪队列</h3>
                  <span className="work-count-chip tnum">
                    {listGroups.queue.length}
                  </span>
                </div>
              </div>
              <div className="ledger-list-rows">
                {listGroups.queue.map(renderListRow)}
              </div>
            </section>
          )}

          {/* Empty filtered notice */}
          {filteredWorks.length === 0 && (
            <div className="work-state-panel compact">
              <div className="work-state-title">当前筛选条件下无匹配事项</div>
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-secondary"
                onClick={() => {
                  setSearchQuery("");
                  updateViewportMemory((prev) => ({
                    ...prev,
                    projectFilter: "",
                  }));
                }}
              >
                清空筛选条件
              </button>
            </div>
          )}

          {/* Group 4: Terminal (Collapsed by default) */}
          {listGroups.terminal.length > 0 && (
            <section
              className="ledger-group is-terminal"
              data-testid="ledger-group-terminal"
            >
              <button
                type="button"
                className="ledger-group-collapse-head"
                aria-expanded={terminalExpanded}
                onClick={() => setTerminalExpanded((v) => !v)}
                data-testid="ledger-terminal-toggle"
              >
                {terminalExpanded ? (
                  <ChevronDown size={13} aria-hidden="true" />
                ) : (
                  <ChevronRight size={13} aria-hidden="true" />
                )}
                <h3 className="ledger-group-title">
                  已完成与归档事项
                </h3>
                <span className="work-count-chip tnum">
                  {listGroups.terminal.length}
                </span>
              </button>
              {terminalExpanded && (
                <>
                  <div className="ledger-list-rows">
                    {listGroups.terminal
                      .slice(0, terminalVisibleLimit)
                      .map(renderListRow)}
                  </div>
                  {listGroups.terminal.length > terminalVisibleLimit && (
                    <div className="ledger-terminal-more-row">
                      <button
                        type="button"
                        className="work-btn work-btn-xs work-btn-ghost"
                        onClick={() =>
                          setTerminalVisibleLimit((prev) => prev + 40)
                        }
                        data-testid="ledger-terminal-show-more"
                      >
                        显示更多（剩余{" "}
                        {listGroups.terminal.length - terminalVisibleLimit} 项）
                      </button>
                    </div>
                  )}
                </>
              )}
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
                          onClick={() => selectInspectedWork(entry.workId!)}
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

      {/* Sticky Floating Bulk Action Bar */}
      {selectedBulkIds.length > 0 && (
        <div
          className="ledger-bulk-bar"
          role="region"
          aria-label="批量操作条"
          data-testid="ledger-bulk-bar"
        >
          <span className="ledger-bulk-count tnum">
            已选 {selectedBulkIds.length} 项
          </span>
          <div className="ledger-bulk-actions">
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-primary"
              disabled={bulkBusy}
              onClick={() => void handleBulkApprove()}
              data-testid="ledger-bulk-approve"
            >
              <Check size={11} aria-hidden="true" />
              <span>批量批准</span>
            </button>
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-secondary"
              disabled={bulkBusy}
              onClick={() => void handleBulkPause()}
              data-testid="ledger-bulk-pause"
            >
              <Pause size={11} aria-hidden="true" />
              <span>批量暂停</span>
            </button>
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-danger-soft"
              disabled={bulkBusy}
              onClick={handleBulkCompost}
              data-testid="ledger-bulk-compost"
            >
              <Archive size={11} aria-hidden="true" />
              <span>批量弃用强停</span>
            </button>
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-ghost"
              disabled={bulkBusy}
              onClick={() => {
                setSelectedBulkIds([]);
              }}
            >
              清空
            </button>
          </div>
        </div>
      )}
    </div>
  );

  const renderBoardView = () => (
    <div className="ledger-board-view" data-testid="ledger-board-view">
      {!hasAnyWorks ? (
        <>
          {renderQuickCaptureBar()}
          {renderZeroWorksOnboarding()}
        </>
      ) : (
        <div className="ledger-board-columns">
          {BOARD_COLUMNS.map((col) => {
            const items = boardColumnsData[col.id];
            const isCollapsed = Boolean(col.cold && collapsedBoardCols[col.id]);
            if (isCollapsed) {
              return (
                <button
                  key={col.id}
                  type="button"
                  className="ledger-board-col is-collapsed"
                  onClick={() =>
                    setCollapsedBoardCols((prev) => ({
                      ...prev,
                      [col.id]: false,
                    }))
                  }
                  title={`展开「${col.label}」列 (${items.length})`}
                  data-testid={`board-col-toggle-${col.id}`}
                >
                  <span className="ledger-board-collapsed-label">
                    {col.label}
                  </span>
                  <span className="work-count-chip tnum">{items.length}</span>
                </button>
              );
            }
            return (
              <section
                key={col.id}
                className={`ledger-board-col col-${col.id}`}
                data-testid={`board-col-${col.id}`}
              >
                <div className="ledger-board-col-head">
                  <div className="ledger-board-col-title-wrap">
                    <WorkStatusMark
                      status={col.id === "terminal" ? "done" : col.id}
                      size={11}
                      pulse={false}
                      decorative
                    />
                    <span className="ledger-board-col-title">{col.label}</span>
                    <span className="work-count-chip tnum">{items.length}</span>
                  </div>
                  {col.cold && (
                    <button
                      type="button"
                      className="work-icon-btn"
                      onClick={() =>
                        setCollapsedBoardCols((prev) => ({
                          ...prev,
                          [col.id]: true,
                        }))
                      }
                      aria-label={`折叠「${col.label}」列`}
                      title={`折叠「${col.label}」列`}
                      data-testid={`board-col-toggle-${col.id}`}
                    >
                      <ChevronLeftMini />
                    </button>
                  )}
                </div>

                <div className="ledger-board-cards">
                  {items.length === 0 ? (
                    <div className="ledger-board-empty">暂无</div>
                  ) : (
                    items.map((w) => {
                      const isInspected = inspectedWorkId === w.id;
                      const liveState = w.liveExecution?.state;
                      const inPlaceAwaiting = resolveWorkInPlaceAwaitingState(w);
                      const conflictInfo = resolveWorkIntegrationConflictInfo(w);
                      const isLivePulse =
                        liveState === "running" ||
                        liveState === "auditing" ||
                        liveState === "queued";
                      const cardBoundSessions = hostSessions.filter(
                        (s) => bridgeData.sessionBindings[s.id] === w.id,
                      );
                      const worktreeCtx = resolveWorkWorktreeContext({
                        nodeId: effectiveHostId,
                        work: w,
                        boundSessions: cardBoundSessions,
                        gitStatusByCwd: snapshot.gitStatusByCwd,
                        worktreesByRepo: snapshot.worktreesByRepo,
                      });

                      return (
                        <button
                          key={w.id}
                          type="button"
                          className={`ledger-board-card status-${w.status}${
                            isInspected ? " is-inspected" : ""
                          }`}
                          onClick={() => selectInspectedWork(w.id)}
                          onDoubleClick={() =>
                            onSelectWorkId(w.id, effectiveHostId)
                          }
                          data-testid={`board-card-${w.id}`}
                        >
                          <div className="ledger-board-card-line1">
                            <WorkStatusMark
                              status={w.status}
                              size={11}
                              decorative
                            />
                            <span
                              className="ledger-board-card-title is-truncate"
                              title={w.title}
                            >
                              {w.title}
                            </span>
                          </div>
                          <div className="ledger-board-card-line2 mono tnum">
                            <span className="ledger-board-card-proj is-truncate">
                              {w.projectKey || "未绑定"}
                            </span>
                            <span className="ledger-board-card-signals">
                              {inPlaceAwaiting ? (
                                <span
                                  className="ledger-board-awaiting-badge tone-warn"
                                  data-testid={`board-card-inplace-awaiting-${w.id}`}
                                >
                                  {inPlaceAwaiting.autoPassedByReview === true
                                    ? "审查已过 · 待提交"
                                    : "待确认提交"}
                                </span>
                              ) : liveState === "awaiting_landing" ? (
                                <span className="ledger-board-awaiting-badge tone-warn">
                                  待落盘合入
                                </span>
                              ) : liveState === "merge_conflict" ? (
                                conflictInfo?.kind === "contract_drift_failed" ? (
                                  <span
                                    className="ledger-board-awaiting-badge tone-warn"
                                    data-testid={`board-card-contract-drift-${w.id}`}
                                  >
                                    契约待重验
                                  </span>
                                ) : conflictInfo?.kind === "fast_forward_failed" ? (
                                  <span className="ledger-board-awaiting-badge tone-danger">
                                    快进受阻
                                  </span>
                                ) : (
                                  <span className="ledger-board-awaiting-badge tone-danger">
                                    合入冲突
                                  </span>
                                )
                              ) : isLivePulse ? (
                                <span className="ledger-board-pulse-badge">
                                  <span
                                    className="ledger-board-pulse-dot"
                                    aria-hidden="true"
                                  />
                                  <span>
                                    {WORK_LIVE_EXECUTION_LABEL[liveState]}
                                  </span>
                                </span>
                              ) : worktreeCtx ? (
                                <span
                                  className="work-worktree-chip-mini mono"
                                  title={`隔离 Worktree: ${worktreeCtx.worktreePath}`}
                                  data-testid={`board-card-worktree-${w.id}`}
                                >
                                  <GitFork size={9} aria-hidden="true" />
                                  <span className="is-truncate">
                                    {worktreeCtx.branchName}
                                  </span>
                                </span>
                              ) : null}
                              <MicroStageRail status={w.status} />
                            </span>
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );

  const hasConcurrentInPlacePeerFor = (
    targetWork: WorkRecordDto | null | undefined,
    worksList: readonly WorkRecordDto[],
  ): boolean => {
    if (!targetWork) return false;
    const mountId = targetWork.workspaceMountId;
    const projKey = targetWork.projectKey?.toLowerCase() ?? null;
    if (!mountId && !projKey) return false;
    return worksList.some((peer) => {
      if (peer.id === targetWork.id || isWorkTerminal(peer.status)) return false;
      const sameWorkspace =
        (mountId && peer.workspaceMountId === mountId) ||
        (projKey && peer.projectKey?.toLowerCase() === projKey);
      if (!sameWorkspace) return false;
      const hasInPlaceWriteLease = (peer.activeLeases ?? []).some(
        (l) =>
          l.status === "active" &&
          l.isolationKind === "none" &&
          l.access === "read_write",
      );
      const isRunningWrite =
        peer.status === "active" &&
        peer.traits?.researchOnly !== true &&
        peer.liveExecution?.state === "running";
      return hasInPlaceWriteLease || isRunningWrite;
    });
  };

  const renderUnifiedStageDrawer = () => {
    if (!inspectedWork || !inspectedCard) return null;
    const inspectedRolesCatalog =
      rolesCatalog ?? snapshot.rolesByNode?.[effectiveHostId];
    return (
      <div
        className={`ledger-micro-drawer-slot${
          ledgerTab === "graph" ? " is-graph-overlay" : ""
        }`}
        data-testid="ledger-micro-drawer-slot"
      >
        <WorkStageDrawer
          nodeId={effectiveHostId}
          work={inspectedWork}
          card={inspectedCard}
          allWorks={allKnownWorks}
          edges={hostGraph?.edges}
          hostWorkspaces={activeHost?.workspaceEntries ?? []}
          pendingItems={inspectedPendingItems}
          activeSession={inspectedActiveSession}
          boundSessions={inspectedBoundSessions}
          allSessions={hostSessions}
          rolesCatalog={inspectedRolesCatalog}
          hasConcurrentInPlaceWritePeer={hasConcurrentInPlacePeerFor(
            inspectedWork,
            allKnownWorks,
          )}
          effectiveCwd={inspectedWorkCwd}
          busy={busyWorkId === inspectedWork.id}
          refreshSeq={drawerRefreshSeq}
          onClose={closeStageDrawer}
          onOpenHome={(id) => onSelectWorkId(id, effectiveHostId)}
          onSelectWork={(id) => selectInspectedWork(id)}
          onSelectSession={(sid, hid) =>
            onSelectSession(sid, hid || effectiveHostId)
          }
          onOpenSubagent={(sid, hid) =>
            (onOpenSubagent ?? onSelectSession)(sid, hid || effectiveHostId)
          }
          onOpenWorkInspector={onOpenWorkInspector}
          onQuickAction={handleQuickWorkAction}
          onDispatchWork={
            onDispatchWork || bridge.dispatchWork
              ? handleDispatchFromWork
              : undefined
          }
          onTriageWork={bridge.triageWork ? handleTriageWork : undefined}
          onUpdateWork={handleUpdateWork}
          onRequestFriction={handleRequestFriction}
          onMountWorkspace={handleMountWorkspace}
          onInheritHeritage={handleInheritHeritage}
          onResolveWorkPending={handleResolveWorkPending}
          onResolveApproval={handleResolveApproval}
          onAnswerQuestion={handleAnswerQuestion}
          onRespondElicitation={handleRespondElicitation}
          onDeferPending={(entry) =>
            setDeferredIds((prev) =>
              prev.includes(entry.id) ? prev : [...prev, entry.id],
            )
          }
          onOpenAsk={
            onAskMetis
              ? (work, quote) =>
                  onAskMetis({ work, quote, hostId: effectiveHostId })
              : undefined
          }
          onOpenFile={onOpenFile}
        />
      </div>
    );
  };

  return (
    <section
      className="main-pane work-view work-ledger-view"
      data-testid="main-pane"
      data-focus-region="stream"
    >
      {selectedWorkId &&
      !workItemIsHydrating &&
      !workItemIsOffline &&
      !workItemIsUnsupported &&
      !workItemIsError ? (
        <WorkItemHomeView
          nodeId={workItemHostId}
          workId={selectedWorkId}
          bridgeData={workItemBridgeData}
          allWorks={workItemAllKnownWorks}
          graphEdges={workItemGraphEdges}
          sessions={snapshot.sessions}
          hostWorkspaces={workItemHost?.workspaceEntries ?? []}
          rolesCatalog={rolesCatalog ?? snapshot.rolesByNode?.[workItemHostId]}
          hasConcurrentInPlaceWritePeer={hasConcurrentInPlacePeerFor(
            workItemAllKnownWorks.find((w) => w.id === selectedWorkId),
            workItemAllKnownWorks,
          )}
          onBack={onBackFromWork ?? (() => onSelectWorkId(null))}
          onFocusProjectInGraph={
            onFocusProjectInGraph ??
            ((projectKey) => {
              updateViewportMemory((prev) => ({
                ...prev,
                projectFilter: projectKey,
                selectedNodeId: null,
              }));
              setLedgerTab("graph");
              onSelectWorkId(null);
            })
          }
          onSelectWork={(id) => onSelectWorkId(id, workItemHostId)}
          onSelectSession={onSelectSession}
          onOpenSubagent={onOpenSubagent ?? onSelectSession}
          onCreateWorkSession={
            onCreateWorkSession
              ? (work, cwd, hostIdOverride, explicitRoleId) =>
                  onCreateWorkSession(
                    work,
                    cwd,
                    hostIdOverride ?? workItemHostId,
                    explicitRoleId,
                  )
              : undefined
          }
          onOpenWorkInspector={onOpenWorkInspector}
          onOpenFile={onOpenFile}
          onRequestFriction={(action, work, card, opts) =>
            handleRequestFriction(action, work, card, {
              ...opts,
              hostId: workItemHostId,
              candidateWorks: workItemAllKnownWorks,
            })
          }
          onAskMetis={
            onAskMetis
              ? (work) => onAskMetis({ work, hostId: workItemHostId })
              : undefined
          }
          externalFocusedArtifact={
            focusedWorkArtifact && focusedWorkArtifact.workId === selectedWorkId
              ? {
                  artifactId: focusedWorkArtifact.artifactId,
                  nonce: focusedWorkArtifact.nonce,
                }
              : null
          }
          onUpdated={async () => {
            await loadHostWorkData(workItemHostId);
            if (ledgerTabRef.current === "graph") void loadGraph(workItemHostId);
          }}
          refreshSeq={homeRefreshSeq}
        />
      ) : (
        <div className="ledger-shell" data-testid="work-ledger-view">
          {renderLedgerHeader()}

          {isHydrating ? (
            <div className="work-scroll">
              <div className="work-container ledger-container">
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
          ) : isOffline ? (
            <div className="work-scroll">
              <div className="work-container ledger-container">
                <div
                  className="work-state-panel"
                  data-testid="work-offline-state"
                >
                  <WifiOff size={22} className="work-state-icon" />
                  <div className="work-state-title">
                    节点「{activeHost?.name ?? effectiveHostId}」当前离线
                  </div>
                  <div className="work-state-desc">
                    暂时无法同步事项状态；节点恢复连接后将自动更新。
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
          ) : isUnsupported ? (
            <div className="work-scroll">
              <div className="work-container ledger-container">
                <div
                  className="work-state-panel"
                  data-testid="work-unsupported-state"
                >
                  <Server size={22} className="work-state-icon" />
                  <div className="work-state-title">
                    当前节点暂不支持事项管理
                  </div>
                  <div className="work-state-desc">
                    节点「{activeHost?.name ?? effectiveHostId}」尚未升级至支持事项接口的 Metis Server，升级后刷新即可启用。
                  </div>
                  {alternateOnlineHost && (
                    <button
                      type="button"
                      className="work-btn work-btn-sm work-btn-secondary"
                      onClick={() => handleSelectHost(alternateOnlineHost.id)}
                    >
                      切换到在线节点：{alternateOnlineHost.name}
                    </button>
                  )}
                </div>
              </div>
            </div>
          ) : isError ? (
            <div className="work-scroll">
              <div className="work-container ledger-container">
                <div className="work-state-panel" data-testid="work-error-state">
                  <AlertTriangle
                    size={22}
                    className="work-state-icon tone-danger"
                  />
                  <div className="work-state-title">加载全局总览失败</div>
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
          ) : ledgerTab === "lenses" ? (
            <div className="work-scroll">
              <div className="work-container ledger-container">
                <div
                  className="ledger-lenses-wrap"
                  data-testid="work-ledger-lenses"
                >
                  <div
                    className="work-lens-tabs"
                    role="tablist"
                    aria-label="透镜类型"
                  >
                    {LENS_TABS.map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={lensKind === tab.id}
                        className={`work-lens-tab ${
                          lensKind === tab.id ? "active" : ""
                        }`}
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
                    onSelectWork={(id) => onSelectWorkId(id, effectiveHostId)}
                    onHighlightWorks={handleHighlightWorksFromLens}
                    onProposeEvolution={() => void handleProposeEvolution()}
                  />
                </div>
              </div>
            </div>
          ) : (
            <div className="ledger-workbench-body">
              {banner && (
                <div
                  className={`work-notice-banner ledger-top-banner tone-${banner.tone}`}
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

              {hasAnyWorks && renderUnifiedFacetBar()}

              <div
                className={`ledger-split-workbench mode-${ledgerTab}${
                  inspectedWork ? " has-drawer" : ""
                }`}
                data-testid="ledger-split-workbench"
              >
                <div
                  className={`ledger-macro-pane${
                    ledgerTab === "graph" ? " is-graph" : ""
                  }`}
                >
                  {ledgerTab === "list" ? (
                    renderListView()
                  ) : ledgerTab === "board" ? (
                    renderBoardView()
                  ) : !hasAnyWorks ? (
                    <div className="ledger-graph-empty-wrap">
                      {renderQuickCaptureBar()}
                      {renderZeroWorksOnboarding()}
                    </div>
                  ) : (
                    <div
                      className="ledger-graph-stage"
                      data-testid="ledger-graph-workspace"
                    >
                      <WorkGraphView
                        graph={hostGraph}
                        loading={graphLoading}
                        projectFilter={projectFilter}
                        projects={allProjects}
                        includeTerminal={graphIncludeTerminal}
                        direction={graphDirection}
                        onChangeProject={(project) =>
                          updateViewportMemory((prev) => ({
                            ...prev,
                            projectFilter: project,
                            selectedNodeId: null,
                          }))
                        }
                        onToggleTerminal={(next) =>
                          updateViewportMemory((prev) => ({
                            ...prev,
                            includeTerminal: next,
                          }))
                        }
                        onChangeDirection={(dir) =>
                          updateViewportMemory((prev) => ({
                            ...prev,
                            direction: dir,
                          }))
                        }
                        onRefresh={() => void loadGraph(effectiveHostId)}
                        onPeekWork={(id) =>
                          updateViewportMemory((prev) => ({
                            ...prev,
                            selectedNodeId:
                              prev.selectedNodeId === id ? null : id,
                          }))
                        }
                        onSelectWork={(id) =>
                          onSelectWorkId(id, effectiveHostId)
                        }
                        onBackgroundClick={() => {
                          if (inspectedWorkId !== null) {
                            closeStageDrawer();
                          }
                        }}
                        selectedNodeId={inspectedWorkId}
                        viewport={{
                          panX: viewportMemory.panX,
                          panY: viewportMemory.panY,
                          zoom: viewportMemory.zoom,
                        }}
                        onViewportChange={handleGraphViewportChange}
                        highlightedNodeIds={highlightedNodeIds}
                        highlightLabel={effectiveHighlightLabel}
                        onClearHighlight={handleClearHighlight}
                        activeWorkIds={activeWorkIds}
                        blockedWorkIds={blockedWorkIds}
                        hideSidebar
                      />
                    </div>
                  )}
                </div>

                {/* Unified Docked Right Micro Stage & Artifact Drawer */}
                {renderUnifiedStageDrawer()}
              </div>
            </div>
          )}
        </div>
      )}

      {frictionRequest && (
        <WorkFrictionConfirm
          key={`${frictionRequest.work.id}:${frictionRequest.action}:${frictionRequest.resolution ?? ""}:${frictionRequest.batchWorks?.length ?? 1}`}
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

function ChevronLeftMini() {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M10 3.5 L5.5 8 L10 12.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
