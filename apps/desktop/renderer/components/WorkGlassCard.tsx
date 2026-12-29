import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Archive,
  ArrowUpRight,
  Bot,
  Check,
  Clock,
  ExternalLink,
  FileDiff,
  FilePlus2,
  FolderGit2,
  FolderMinus,
  GitBranch,
  GitFork,
  MessageSquareText,
  MoreHorizontal,
  Play,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { formatDurationMs } from "@metis/client-core/presentation";
import type { WorkIntakeTriageMetadataDto } from "@metis/protocol/work";
import { useMetisBridge } from "../bridge/context";
import {
  isInternalMetisControlCwd,
  sameWorkspacePath,
  type ParsedFileReference,
} from "../bridge/path-utils";
import { deriveDesktopSubagentPresentation } from "../bridge/subagent-presentation";
import type {
  ApprovalDecision,
  BridgePendingInteractionDto,
  ElicitationReplyPayload,
  SessionItem,
  WorkActionArtifactInputDto,
  WorkActionRequest,
  WorkActionResponse,
  WorkArtifactId,
  WorkArtifactKind,
  WorkAskQuoteContextDto,
  WorkAutonomyLevel,
  WorkConflictResolution,
  WorkDecompositionProposalDto,
  WorkDetailResponse,
  WorkEdgeDto,
  WorkGlassBoxCardDto,
  WorkId,
  WorkRecordDto,
  WorkStatus,
  WorkTriageRequest,
  WorkWorkspaceDriverKind,
  WorkspaceEntry,
} from "../bridge/types";
import { MetisCheckbox, MetisSelect } from "./primitives/index";
import { SelectionPopover } from "./SelectionPopover";
import { useLiveElapsedMs } from "./useLiveElapsedMs";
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
  isMainlineStage,
  requiresApproveFriction,
  resolvePrimaryTopLevelSession,
  resolveWorkStagePrimaryAction,
  type WorkApproveUiOptions,
  type WorkHandoffDispatchOptions,
  type WorkSendBackResult,
  type WorkSendBackSubmitPayload,
} from "./WorkSharedSections";
import { MAX_SNIPPET_CHARS, getSelectionRect } from "./selection-utils";
import {
  WORK_ARTIFACT_KIND_LABEL,
  WORK_AUTONOMY_LABEL,
  WORK_ISOLATION_LABEL,
  WORK_LIVE_EXECUTION_LABEL,
  WORK_RISK_LABEL,
  WORK_STATUS_LABEL,
  buildDefaultInPlaceCommitMessage,
  formatWorkRoleLabel,
  isWorkTerminal,
  resolveDefaultIsolateChecked,
  resolveWorkInPlaceAwaitingState,
  resolveWorkWorktreeContext,
  type WorkRoleCatalogItem,
} from "./work-view-utils";

export interface WorkStageDrawerProps {
  readonly nodeId: string;
  readonly work: WorkRecordDto;
  readonly card: WorkGlassBoxCardDto;
  readonly allWorks: readonly WorkRecordDto[];
  readonly edges?: readonly WorkEdgeDto[];
  readonly hostWorkspaces: readonly WorkspaceEntry[];
  readonly pendingItems?: readonly BridgePendingInteractionDto[];
  readonly activeSession?: SessionItem | null;
  readonly boundSessions?: readonly SessionItem[];
  readonly allSessions?: readonly SessionItem[];
  readonly rolesCatalog?: readonly WorkRoleCatalogItem[];
  readonly hasConcurrentInPlaceWritePeer?: boolean;
  readonly effectiveCwd?: string;
  readonly codeWorkspaceEnabled?: boolean;
  readonly inThread?: boolean;
  readonly embeddedInRightDock?: boolean;
  readonly busy?: boolean;
  readonly refreshSeq?: number;
  readonly onClose?: () => void;
  readonly onOpenHome?: (workId: WorkId) => void;
  readonly onSelectWork?: (workId: WorkId) => void;
  readonly onSelectSession?: (sessionId: string, hostId?: string) => void;
  readonly onOpenSubagent?: (subagentId: string, hostId?: string) => void;
  readonly onOpenWorkInspector?: (target: {
    readonly hostId: string;
    readonly cwd: string;
    readonly project?: string;
    readonly tab?: "diff" | "files";
  }) => void;
  readonly onQuickAction: (
    req: WorkActionRequest,
  ) => Promise<WorkActionResponse | boolean | void> | void;
  readonly onDispatchWork?: (
    work: WorkRecordDto,
    cwd?: string,
    opts?: WorkHandoffDispatchOptions,
  ) => Promise<void>;
  readonly onTriageWork?: (req: WorkTriageRequest) => Promise<void>;
  readonly onUpdateWork?: (patch: {
    readonly workId: WorkId;
    readonly autonomy?: WorkAutonomyLevel;
    readonly traits?: Readonly<Record<string, unknown>>;
  }) => Promise<void>;
  readonly onRequestFriction: (
    action: "approve" | "land_integration" | "compost" | "supersede" | "resolve_conflict",
    work: WorkRecordDto,
    card: WorkGlassBoxCardDto,
    opts?: {
      readonly resolution?: WorkConflictResolution;
      readonly explicitChecklist?: readonly string[];
      readonly toStatus?: WorkStatus;
      readonly commitInPlace?: boolean;
      readonly commitPaths?: readonly string[];
      readonly commitMessage?: string;
    },
  ) => void;
  readonly onMountWorkspace: (
    workId: WorkId,
    op: "mount" | "unmount",
    opts?: {
      readonly driver?: WorkWorkspaceDriverKind;
      readonly rootPath?: string;
    },
  ) => Promise<void>;
  readonly onInheritHeritage: (
    sourceWorkId: WorkId,
    targetWorkId: WorkId | "__new__",
  ) => Promise<void>;
  readonly onResolveWorkPending?: (
    item: BridgePendingInteractionDto,
    actionId: string,
    note: string,
  ) => Promise<void>;
  readonly onResolveApproval?: (
    requestId: string,
    sessionId: string,
    decision: ApprovalDecision,
    note?: string,
  ) => Promise<void>;
  readonly onAnswerQuestion?: (
    requestId: string,
    sessionId: string,
    answer: string,
  ) => Promise<void>;
  readonly onRespondElicitation?: (
    requestId: string,
    sessionId: string,
    reply: ElicitationReplyPayload,
  ) => Promise<void>;
  readonly onDeferPending?: (item: BridgePendingInteractionDto) => void;
  readonly onOpenAsk?: (work: WorkRecordDto, quote?: WorkAskQuoteContextDto) => void;
  readonly onOpenFile?: (target: ParsedFileReference) => void;
  readonly externalFocusedArtifact?: {
    readonly artifactId: WorkArtifactId;
    readonly nonce: number;
  } | null;
}

export type WorkGlassCardProps = WorkStageDrawerProps;

const ADD_ARTIFACT_KINDS: readonly WorkArtifactKind[] = [
  "lesson",
  "decision",
  "note",
  "spec",
  "proof",
  "review",
];

const AUTONOMY_ORDER: readonly WorkAutonomyLevel[] = ["observe", "auto", "off"];

export function resolveWorkStageDiffTarget(
  nodeId: string,
  detail: Pick<WorkDetailResponse, "mount" | "work" | "linkedCwd">,
): {
  readonly hostId: string;
  readonly workspaceId: string;
  readonly cwd: string;
} | null {
  const cwd = detail.linkedCwd?.trim() || detail.mount?.rootPath?.trim();
  if (!cwd) return null;
  const mountHostId =
    typeof detail.mount?.config?.hostId === "string" &&
    detail.mount.config.hostId.trim()
      ? detail.mount.config.hostId.trim()
      : "";
  return {
    hostId: mountHostId || nodeId,
    workspaceId: detail.mount?.id ?? detail.work.projectKey ?? detail.work.id,
    cwd,
  };
}

function readSplitProposal(
  work: WorkRecordDto,
): WorkDecompositionProposalDto | null {
  const raw = work.traits?.splitProposal;
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.children) || obj.children.length === 0) return null;
  return {
    parentId: (typeof obj.parentId === "string" ? obj.parentId : work.id) as WorkId,
    ...(typeof obj.summary === "string" ? { summary: obj.summary } : {}),
    children: obj.children as WorkDecompositionProposalDto["children"],
    ...(obj.parentMetrics && typeof obj.parentMetrics === "object"
      ? {
          parentMetrics:
            obj.parentMetrics as WorkDecompositionProposalDto["parentMetrics"],
        }
      : {}),
  };
}

function readIntakeTriage(
  work: WorkRecordDto,
): WorkIntakeTriageMetadataDto | null {
  const raw = work.traits?.intakeTriage;
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.state !== "string") return null;
  return raw as WorkIntakeTriageMetadataDto;
}

function LiveSessionMiniStrip({
  session,
  rolesCatalog,
  liveSummary,
  liveStateLabel,
  onOpenSession,
}: {
  readonly session?: SessionItem | null;
  readonly rolesCatalog?: readonly WorkRoleCatalogItem[];
  readonly liveSummary?: string | null;
  readonly liveStateLabel?: string;
  readonly onOpenSession?: () => void;
}) {
  const pres = session ? deriveDesktopSubagentPresentation({ session }) : null;
  const liveElapsedMs = useLiveElapsedMs({
    active: Boolean(pres?.isActive),
    startedAtMs: pres?.startedAtMs ?? undefined,
    settledMs: pres
      ? pres.isActive
        ? pres.settledBaseMs
        : pres.elapsedMs
      : 0,
    minElapsedMs: pres?.minElapsedMs ?? 0,
    cadence: "second",
  });

  const elapsedDisplay =
    liveElapsedMs > 0
      ? formatDurationMs(liveElapsedMs, {
          variant: "compact",
          live: Boolean(pres?.isActive),
        })
      : pres?.fallbackElapsedLabel || (pres?.isActive ? "0s" : "");

  const roleLabel =
    session?.subagentLabel?.trim() ||
    session?.subagentName?.trim() ||
    session?.roleName?.trim() ||
    formatWorkRoleLabel(session?.roleId, rolesCatalog) ||
    "执行会话";

  return (
    <div
      className={`work-peek-run-strip is-${pres?.tone ?? "running"}`}
      data-testid="work-peek-run-strip"
    >
      <div className="work-peek-run-left">
        <span className="work-peek-run-dot" aria-hidden="true" />
        <Bot size={12} aria-hidden="true" />
        <span className="work-peek-run-role">{roleLabel}</span>
        <span className="work-peek-run-status">
          {liveStateLabel || pres?.label || "推进中"}
        </span>
        {liveSummary && (
          <span className="work-peek-run-note" title={liveSummary}>
            {liveSummary}
          </span>
        )}
        {elapsedDisplay && (
          <span className="work-peek-run-elapsed mono tnum">
            <Clock size={10} aria-hidden="true" />
            <span>{elapsedDisplay}</span>
          </span>
        )}
      </div>
      {onOpenSession && (
        <button
          type="button"
          className="work-btn work-btn-xs work-btn-ghost"
          onClick={onOpenSession}
        >
          <span>查看过程</span>
          <ArrowUpRight size={11} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

export function WorkStageDrawer({
  nodeId,
  work: propWork,
  card: propCard,
  allWorks,
  edges: propEdges,
  hostWorkspaces,
  pendingItems = [],
  activeSession = null,
  boundSessions = [],
  allSessions = [],
  rolesCatalog,
  hasConcurrentInPlaceWritePeer = false,
  effectiveCwd: propEffectiveCwd,
  codeWorkspaceEnabled = true,
  inThread = false,
  embeddedInRightDock = false,
  busy = false,
  refreshSeq = 0,
  onClose,
  onOpenHome,
  onSelectWork,
  onSelectSession,
  onOpenWorkInspector,
  onQuickAction,
  onDispatchWork,
  onTriageWork,
  onUpdateWork,
  onRequestFriction,
  onMountWorkspace,
  onInheritHeritage,
  onOpenAsk,
  onOpenFile,
  externalFocusedArtifact = null,
}: WorkStageDrawerProps) {
  const { bridge, snapshot } = useMetisBridge();
  const effectiveRolesCatalog = useMemo<readonly WorkRoleCatalogItem[]>(
    () => rolesCatalog ?? snapshot?.rolesByNode?.[nodeId] ?? [],
    [nodeId, rolesCatalog, snapshot?.rolesByNode],
  );
  const [footerIsolateChecked, setFooterIsolateChecked] = useState(false);
  const [commitInPlace, setCommitInPlace] = useState(false);
  const [commitMessage, setCommitMessage] = useState(() =>
    buildDefaultInPlaceCommitMessage(propWork),
  );
  const [detailState, setDetailState] = useState<{
    readonly nodeId: string;
    readonly data: WorkDetailResponse;
  } | null>(null);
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

  // Send-back modal state
  const [sendBackModal, setSendBackModal] = useState<{
    readonly open: boolean;
    readonly mode: "active" | "shaping";
    readonly criterion: string | null;
  }>({ open: false, mode: "active", criterion: null });
  const [feedbackNotice, setFeedbackNotice] = useState<{
    readonly tone: "info" | "warn";
    readonly text: string;
  } | null>(null);

  // Inline micro-forms
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [artifactFormOpen, setArtifactFormOpen] = useState(false);
  const [artifactKind, setArtifactKind] = useState<WorkArtifactKind>("lesson");
  const [artifactTitle, setArtifactTitle] = useState("");
  const [artifactContent, setArtifactContent] = useState("");
  const [mountFormOpen, setMountFormOpen] = useState(false);
  const [mountDriver, setMountDriver] = useState<WorkWorkspaceDriverKind>(
    hostWorkspaces[0]?.isGitRepo ? "git" : "folder",
  );
  const [mountPath, setMountPath] = useState(hostWorkspaces[0]?.cwd ?? "");
  const [inheritOpen, setInheritOpen] = useState(false);
  const [inheritTargetId, setInheritTargetId] = useState<string>("__new__");
  const [localBusy, setLocalBusy] = useState(false);
  const [worktreeRemoveOpen, setWorktreeRemoveOpen] = useState(false);

  const [selectionPop, setSelectionPop] = useState<{
    rect: DOMRect;
    text: string;
    artifactId?: WorkArtifactId;
    label: string;
  } | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const moreMenuRef = useRef<HTMLDivElement | null>(null);

  // Reset local state when switching to a different work item
  useEffect(() => {
    setMoreMenuOpen(false);
    setSendBackModal({ open: false, mode: "active", criterion: null });
    setFeedbackNotice(null);
    setArtifactFormOpen(false);
    setMountFormOpen(false);
    setInheritOpen(false);
    setWorktreeRemoveOpen(false);
    setSelectionPop(null);
    setFocusedArt(null);
  }, [propWork.id]);

  const firstHostWsCwd = hostWorkspaces[0]?.cwd ?? "";
  const firstHostWsIsGit = hostWorkspaces[0]?.isGitRepo === true;
  const prevMountNodeIdRef = useRef(nodeId);
  useEffect(() => {
    const hostChanged = prevMountNodeIdRef.current !== nodeId;
    prevMountNodeIdRef.current = nodeId;
    if (hostChanged) {
      setMountFormOpen(false);
    }
    if (hostChanged || !mountFormOpen) {
      setMountDriver(firstHostWsIsGit ? "git" : "folder");
      setMountPath(firstHostWsCwd);
    }
  }, [nodeId, firstHostWsCwd, firstHostWsIsGit, mountFormOpen]);

  // Close overflow menu on outside click or Esc (capture phase so Esc does NOT close the whole drawer)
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

  // Lazily fetch rich WorkDetailResponse (artifacts, edges, children, acceptanceChecks, runs, leases, mount)
  useEffect(() => {
    if (!nodeId || !propWork.id || !bridge.getWorkDetail) {
      setDetailState(null);
      return;
    }
    let active = true;
    const reqNodeId = nodeId;
    const reqWorkId = propWork.id;
    void bridge
      .getWorkDetail(reqNodeId, reqWorkId)
      .then((res) => {
        if (!active) return;
        if (res.ok && res.detail && res.detail.work.id === reqWorkId) {
          setDetailState({ nodeId: reqNodeId, data: res.detail });
        }
      })
      .catch(() => {
        // Non-fatal: drawer renders cleanly from propWork + propCard
      });
    return () => {
      active = false;
    };
  }, [bridge, nodeId, propWork.id, propWork.revision, refreshSeq]);

  const activeDetail =
    detailState &&
    detailState.nodeId === nodeId &&
    detailState.data.work.id === propWork.id
      ? detailState.data
      : null;
  const detailIsFresh =
    activeDetail !== null && activeDetail.work.revision >= propWork.revision;
  const work = detailIsFresh ? activeDetail.work : propWork;
  const candidateCard =
    detailIsFresh &&
    activeDetail.card &&
    activeDetail.card.l1 &&
    activeDetail.card.l2 &&
    activeDetail.card.l3
      ? activeDetail.card
      : propCard;
  const card: WorkGlassBoxCardDto = candidateCard ?? {
    cardId: `crd_fallback_${work.id}`,
    workId: work.id,
    kind: work.status === "review" ? "review" : "decision",
    attentionLevel: "L1",
    createdAt: work.updatedAt,
    l1: {
      badge: WORK_STATUS_LABEL[work.status],
      title: work.title,
      deltaLine: work.summary || "",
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
  const isBusy = busy || localBusy;

  const worksById = useMemo(
    () => new Map<WorkId, WorkRecordDto>(allWorks.map((w) => [w.id, w])),
    [allWorks],
  );

  const mergedEdges = useMemo(() => {
    const seen = new Set<string>();
    const out: WorkEdgeDto[] = [];
    for (const src of [activeDetail?.edges ?? [], propEdges ?? []]) {
      for (const e of src) {
        const key = `${e.fromId}->${e.toId}:${e.kind}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(e);
      }
    }
    return out;
  }, [activeDetail?.edges, propEdges]);

  const incomingBlockers = useMemo(
    () =>
      mergedEdges.filter((e) => e.kind === "blocks" && e.toId === work.id),
    [mergedEdges, work.id],
  );

  const replacementWorkId = useMemo(() => {
    const edge = mergedEdges.find(
      (e) =>
        e.kind === "supersedes" &&
        (e.toId === work.id || e.fromId === work.id),
    );
    if (!edge) return null;
    return edge.toId === work.id ? edge.fromId : edge.toId;
  }, [mergedEdges, work.id]);

  const childrenWorks = useMemo<readonly WorkRecordDto[]>(() => {
    if (activeDetail?.children) return activeDetail.children;
    return mergedEdges
      .filter((e) => e.kind === "parent_of" && e.fromId === work.id)
      .map((e) => worksById.get(e.toId))
      .filter((w): w is WorkRecordDto => Boolean(w));
  }, [activeDetail?.children, mergedEdges, work.id, worksById]);

  const effectiveCwd = useMemo(() => {
    const fromDetail =
      activeDetail?.linkedCwd?.trim() || activeDetail?.mount?.rootPath?.trim();
    if (fromDetail && !isInternalMetisControlCwd(fromDetail)) return fromDetail;
    const activeMountId =
      activeDetail?.work.id === work.id
        ? (activeDetail.mount?.id ?? activeDetail.work.workspaceMountId ?? null)
        : (activeDetail?.mount?.id ?? work.workspaceMountId ?? null);
    if (activeMountId) {
      const leasePath = (activeDetail?.leases ?? work.activeLeases ?? []).find(
        (l) =>
          l.status === "active" &&
          l.mountId === activeMountId &&
          l.checkoutPath?.trim() &&
          !isInternalMetisControlCwd(l.checkoutPath),
      )?.checkoutPath?.trim();
      if (leasePath) return leasePath;
    }
    if (propEffectiveCwd?.trim() && !isInternalMetisControlCwd(propEffectiveCwd)) {
      return propEffectiveCwd.trim();
    }
    if (work.projectKey) {
      const matched = hostWorkspaces.find(
        (ws) =>
          ws.project.toLowerCase() === work.projectKey!.toLowerCase() ||
          sameWorkspacePath(ws.cwd, work.projectKey!),
      );
      if (matched?.cwd?.trim() && !isInternalMetisControlCwd(matched.cwd)) {
        return matched.cwd.trim();
      }
    }
    return undefined;
  }, [
    activeDetail?.leases,
    activeDetail?.linkedCwd,
    activeDetail?.mount?.id,
    activeDetail?.mount?.rootPath,
    activeDetail?.work.id,
    activeDetail?.work.workspaceMountId,
    hostWorkspaces,
    propEffectiveCwd,
    work.activeLeases,
    work.id,
    work.projectKey,
    work.workspaceMountId,
  ]);

  const supportsDiff = useMemo(() => {
    if (activeDetail?.workspaceCapabilities?.supportsDiff !== undefined) {
      return activeDetail.workspaceCapabilities.supportsDiff;
    }
    if (activeDetail?.mount) {
      const driver: string = activeDetail.mount.driver;
      return driver === "git" || driver === "git_worktree";
    }
    if (effectiveCwd) {
      const matchedWs = hostWorkspaces.find((ws) =>
        sameWorkspacePath(ws.cwd, effectiveCwd),
      );
      if (matchedWs) return matchedWs.isGitRepo === true;
    }
    return false;
  }, [
    activeDetail?.mount,
    activeDetail?.workspaceCapabilities?.supportsDiff,
    effectiveCwd,
    hostWorkspaces,
  ]);

  const supportsIsolatedCheckout = useMemo(() => {
    if (activeDetail?.workspaceCapabilities?.supportsIsolatedCheckout !== undefined) {
      return activeDetail.workspaceCapabilities.supportsIsolatedCheckout;
    }
    return supportsDiff;
  }, [
    activeDetail?.workspaceCapabilities?.supportsIsolatedCheckout,
    supportsDiff,
  ]);

  useEffect(() => {
    setFooterIsolateChecked(
      resolveDefaultIsolateChecked(work, supportsIsolatedCheckout),
    );
    setCommitInPlace(false);
    setCommitMessage(buildDefaultInPlaceCommitMessage(work));
  }, [work.id, work.status, supportsIsolatedCheckout, work.traits?.preferredIsolation]);

  const isConflict = card.kind === "conflict";
  const terminal = isWorkTerminal(work.status);
  const liveExec = work.liveExecution ?? null;
  const liveState = liveExec?.state ?? "idle";
  const isLiveRunning =
    liveState === "running" ||
    liveState === "auditing" ||
    liveState === "queued" ||
    activeSession?.status === "running";
  const splitProposal = useMemo(() => readSplitProposal(work), [work]);
  const intakeTriage = useMemo(() => readIntakeTriage(work), [work]);
  const hasActionableTriage = Boolean(
    intakeTriage &&
      (intakeTriage.state === "suggested_merge" ||
        intakeTriage.state === "suggested_conflict" ||
        intakeTriage.state === "triaged") &&
      work.status === "shaping",
  );

  const activeLeases = useMemo(
    () =>
      (activeDetail?.leases ?? work.activeLeases ?? []).filter(
        (l) => l.status === "active",
      ),
    [activeDetail?.leases, work.activeLeases],
  );

  const worktreeCtx = useMemo(
    () =>
      resolveWorkWorktreeContext({
        nodeId,
        work,
        leases: activeDetail?.leases ?? work.activeLeases,
        boundSessions,
        gitStatusByCwd: snapshot?.gitStatusByCwd,
        worktreesByRepo: snapshot?.worktreesByRepo,
      }),
    [
      activeDetail?.leases,
      boundSessions,
      nodeId,
      snapshot?.gitStatusByCwd,
      snapshot?.worktreesByRepo,
      work,
    ],
  );

  const activeInheritTargets = useMemo(
    () => allWorks.filter((w) => w.id !== work.id && !isWorkTerminal(w.status)),
    [allWorks, work.id],
  );

  const runsCount = activeDetail?.runs.length ?? card.l3.runIds.length;
  const acceptanceChecks =
    activeDetail?.acceptanceChecks ?? card.l2.acceptanceChecks;

  // Hardened top-level primary session resolution: NEVER route "进入主对话" to a subagent/sidecar!
  const primaryTakeoverSession = useMemo(
    () =>
      resolvePrimaryTopLevelSession({
        activeSession,
        boundSessions,
        allSessions,
        preferredSessionId: liveExec?.sessionId ?? null,
      }),
    [activeSession, allSessions, boundSessions, liveExec?.sessionId],
  );

  const boundTopLevelSessions = useMemo(() => {
    const out: SessionItem[] = [];
    const seen = new Set<string>();
    const candidates = [
      ...(primaryTakeoverSession ? [primaryTakeoverSession] : []),
      ...(activeSession ? [activeSession] : []),
      ...boundSessions,
    ];
    for (const s of candidates) {
      if (!s || s.archived || s.origin === "subagent" || s.origin === "sidecar") {
        continue;
      }
      if (seen.has(s.id)) continue;
      seen.add(s.id);
      out.push(s);
    }
    return out;
  }, [activeSession, boundSessions, primaryTakeoverSession]);

  const handleCycleAutonomy = async (nextLevel: WorkAutonomyLevel) => {
    if (isBusy) return;
    setLocalBusy(true);
    try {
      if (onUpdateWork) {
        await onUpdateWork({ workId: work.id, autonomy: nextLevel });
      } else if (bridge.updateWork && nodeId) {
        await bridge.updateWork(nodeId, {
          workId: work.id,
          autonomy: nextLevel,
        });
      }
    } finally {
      setLocalBusy(false);
      setMoreMenuOpen(false);
    }
  };

  const handleSendBackSubmit = async (
    payload: WorkSendBackSubmitPayload,
  ): Promise<WorkSendBackResult> => {
    const res = await onQuickAction({
      workId: work.id,
      action: "redirect",
      toStatus: payload.toStatus,
      note: payload.note,
      ...(payload.criterion ? { criterion: payload.criterion } : {}),
      dispatchFollowup: payload.dispatchFollowup,
    });
    if (res === false) {
      return { ok: false, error: "退回操作未成功执行" };
    }
    if (res && typeof res === "object") {
      const actionRes = res as WorkActionResponse;
      if (actionRes.followupError) {
        setFeedbackNotice({
          tone: "warn",
          text: `已退回至「${WORK_STATUS_LABEL[payload.toStatus]}」，但主对话投递提示：${actionRes.followupError}`,
        });
      } else if (actionRes.deliveredToSessionId) {
        setFeedbackNotice({
          tone: "info",
          text:
            payload.toStatus === "shaping"
              ? "已退回「立项」并自动送入主对话重议方案"
              : "已退回「执行」并自动送入主对话继续修改",
        });
      } else {
        setFeedbackNotice({
          tone: "info",
          text: `已退回至「${WORK_STATUS_LABEL[payload.toStatus]}」并记录反馈`,
        });
      }
      return {
        ok: true,
        deliveredToSessionId: actionRes.deliveredToSessionId,
        followupError: actionRes.followupError,
      };
    }
    setFeedbackNotice({
      tone: "info",
      text:
        payload.toStatus === "shaping"
          ? "已退回「立项」重议方案"
          : "已退回「执行」继续修改",
    });
    return { ok: true };
  };

  const handleArtifactSubmit = async () => {
    const title = artifactTitle.trim();
    if (!title || isBusy) return;
    const artifact: WorkActionArtifactInputDto = {
      kind: artifactKind,
      title,
      content: artifactContent.trim() || title,
      l1Summary: (artifactContent.trim() || title).slice(0, 140),
      ...(isMainlineStage(work.status) ? { stage: work.status } : {}),
    };
    await onQuickAction({
      workId: work.id,
      action: "add_artifact",
      artifact,
    });
    setArtifactTitle("");
    setArtifactContent("");
    setArtifactFormOpen(false);
  };

  const handleMountSubmit = async () => {
    const trimmed = mountPath.trim();
    if (!trimmed || isBusy) return;
    await onMountWorkspace(work.id, "mount", {
      driver: mountDriver,
      rootPath: trimmed,
    });
    setMountFormOpen(false);
  };

  const handleInheritSubmit = async () => {
    if (isBusy) return;
    await onInheritHeritage(
      work.id,
      inheritTargetId === "__new__" ? "__new__" : (inheritTargetId as WorkId),
    );
    setInheritOpen(false);
  };

  const handleApproveReview = (opts?: WorkApproveUiOptions) => {
    if (isBusy) return;
    if (work.status === "plan_review" || work.status === "shaping") {
      const isolation =
        opts?.isolation ??
        (supportsIsolatedCheckout
          ? footerIsolateChecked
            ? "isolated"
            : "in_place"
          : undefined);
      const chosenCwd = (opts?.cwd?.trim() || effectiveCwd || "").trim();
      void onQuickAction({
        workId: work.id,
        action: "approve",
        ...(isolation ? { isolation } : {}),
        ...(chosenCwd && !work.workspaceMountId ? { cwd: chosenCwd } : {}),
      });
      return;
    }
    const commitOpts = commitInPlace
      ? {
          commitInPlace: true as const,
          ...(commitMessage.trim() ? { commitMessage: commitMessage.trim() } : {}),
        }
      : {};
    if (requiresApproveFriction(work, card)) {
      onRequestFriction(isConflict ? "resolve_conflict" : "approve", work, card, {
        ...(isConflict ? { resolution: "supersede_peer" as const } : {}),
        ...commitOpts,
      });
      return;
    }
    void onQuickAction({ workId: work.id, action: "approve", ...commitOpts });
  };

  const handleBodyMouseUp = useCallback(() => {
    if (typeof window === "undefined" || !onOpenAsk) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setSelectionPop(null);
      return;
    }
    const container = bodyRef.current;
    if (!container) return;
    const range = sel.getRangeAt(0);
    if (!container.contains(range.commonAncestorContainer)) {
      setSelectionPop(null);
      return;
    }
    const rawText = sel.toString().trim();
    if (!rawText) {
      setSelectionPop(null);
      return;
    }
    const rect = getSelectionRect(range);
    if (!rect) return;
    setSelectionPop({
      rect,
      text: rawText.slice(0, MAX_SNIPPET_CHARS),
      label: work.title,
    });
  }, [onOpenAsk, work.title]);

  const openSessionTarget = () => {
    if (primaryTakeoverSession && onSelectSession) {
      onSelectSession(
        primaryTakeoverSession.id,
        primaryTakeoverSession.hostId || nodeId,
      );
      return;
    }
    if (onOpenHome) onOpenHome(work.id);
  };

  const openInspectorTarget = () => {
    if (!effectiveCwd || !onOpenWorkInspector) return;
    onOpenWorkInspector({
      hostId: nodeId,
      cwd: effectiveCwd,
      project: work.projectKey ?? undefined,
      tab: supportsDiff ? "diff" : "files",
    });
  };

  const sectionOrder = getStageSectionOrder(work.status);

  const renderOrderedSection = (key: (typeof sectionOrder)[number]) => {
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
          artifacts={activeDetail?.artifacts}
          runsCount={runsCount}
          effectiveCwd={effectiveCwd}
          supportsDiff={supportsDiff}
          codeWorkspaceEnabled={codeWorkspaceEnabled}
          focusedArtifactId={focusedArt?.id ?? null}
          focusedArtifactNonce={focusedArt?.nonce ?? 0}
          onOpenInspector={
            effectiveCwd && onOpenWorkInspector ? openInspectorTarget : undefined
          }
          onOpenFile={onOpenFile}
          onSelectSession={
            onSelectSession ? (sid) => onSelectSession(sid, nodeId) : undefined
          }
          onSendBackFinding={(reason) =>
            setSendBackModal({ open: true, mode: "active", criterion: reason })
          }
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
        />
      );
    }
    return (
      <WorkSpecSection
        key="spec"
        nodeId={nodeId}
        effectiveCwd={effectiveCwd}
        work={work}
        artifacts={activeDetail?.artifacts}
        fallbackProse={card.l2.rationale || work.summary || ""}
        allowEdit={false}
        onOpenFile={onOpenFile}
      />
    );
  };

  const worktreeBusySessions = useMemo(
    () =>
      worktreeCtx
        ? (snapshot?.sessions ?? allSessions).filter(
            (s) =>
              !s.archived &&
              s.cwd?.trim() === worktreeCtx.worktreePath &&
              (s.status === "running" ||
                s.status === "approval" ||
                s.status === "question"),
          )
        : [],
    [allSessions, snapshot?.sessions, worktreeCtx],
  );
  const worktreeIdleSessionsCount = useMemo(
    () =>
      worktreeCtx
        ? (snapshot?.sessions ?? allSessions).filter(
            (s) =>
              !s.archived &&
              s.cwd?.trim() === worktreeCtx.worktreePath &&
              s.status !== "running" &&
              s.status !== "approval" &&
              s.status !== "question",
          ).length
        : 0,
    [allSessions, snapshot?.sessions, worktreeCtx],
  );
  const worktreeHostName = useMemo(
    () =>
      snapshot?.hosts.find((h) => h.id === nodeId)?.name ?? nodeId ?? "本机",
    [nodeId, snapshot?.hosts],
  );

  // Build at most 3 high-value header micro-tags (status, non-default autonomy / high risk, worktree branch)
  const headerMicroTags = useMemo(() => {
    const tags: Array<{
      readonly key: string;
      readonly className: string;
      readonly label: string;
      readonly title?: string;
      readonly isWorktree?: boolean;
    }> = [
      {
        key: "status",
        className: `work-micro-tag status-${work.status}`,
        label: isConflict ? card.l1.badge : WORK_STATUS_LABEL[work.status],
      },
    ];
    if (work.autonomy !== "observe") {
      tags.push({
        key: "autonomy",
        className: `work-micro-tag autonomy-${work.autonomy}`,
        label: WORK_AUTONOMY_LABEL[work.autonomy],
      });
    } else if (
      card.l1.risk === "high" ||
      card.l1.risk === "critical" ||
      !card.l1.reversible
    ) {
      tags.push({
        key: "risk",
        className: "work-micro-tag tone-danger",
        label: `${WORK_RISK_LABEL[card.l1.risk]}${!card.l1.reversible ? " · 不可逆" : ""}`,
      });
    }
    if (worktreeCtx && tags.length < 3) {
      tags.push({
        key: "worktree",
        className: "work-micro-tag work-worktree-chip mono",
        label: worktreeCtx.branchName,
        title: `隔离 Worktree: ${worktreeCtx.worktreePath}`,
        isWorktree: true,
      });
    } else if (activeLeases[0] && tags.length < 3) {
      tags.push({
        key: "lease",
        className: "work-micro-tag tone-muted mono",
        label: WORK_ISOLATION_LABEL[activeLeases[0].isolationKind],
        title: activeLeases[0].checkoutPath,
      });
    }
    return tags.slice(0, 3);
  }, [
    activeLeases,
    card.l1.badge,
    card.l1.reversible,
    card.l1.risk,
    isConflict,
    work.autonomy,
    work.status,
    worktreeCtx,
  ]);

  const inheritOptions = useMemo(
    () => [
      { value: "__new__", label: "基于本项经验创建新事项…" },
      ...activeInheritTargets.map((t) => ({
        value: t.id,
        label: `注入到：${t.title}`,
      })),
    ],
    [activeInheritTargets],
  );

  const artifactKindOptions = useMemo(
    () =>
      ADD_ARTIFACT_KINDS.map((k) => ({
        value: k,
        label: WORK_ARTIFACT_KIND_LABEL[k],
      })),
    [],
  );

  const mountDriverOptions = useMemo(
    () => [
      { value: "git" as WorkWorkspaceDriverKind, label: "Git 仓库" },
      { value: "folder" as WorkWorkspaceDriverKind, label: "普通目录" },
    ],
    [],
  );

  return (
    <aside
      className={`work-stage-drawer status-${work.status}${
        isConflict ? " tone-conflict" : ""
      }${inThread ? " is-in-thread" : ""}${
        embeddedInRightDock ? " is-embedded-right-dock" : ""
      }`}
      role="region"
      aria-label={`事项详情：${work.title}`}
      data-testid="work-stage-drawer"
      data-work-id={work.id}
      data-work-status={work.status}
    >
      {/* 1. Clean Single-Layer Header */}
      <header className="work-stage-header">
        <div className="work-stage-header-top">
          <div className="work-stage-title-row">
            <WorkStatusMark status={work.status} size={13} decorative />
            <h3 className="work-stage-title" title={work.title}>
              {work.title}
            </h3>
          </div>
          {!embeddedInRightDock && (
            <div className="work-stage-header-btns">
              {onOpenHome && (
                <button
                  type="button"
                  className="work-icon-btn"
                  onClick={() => onOpenHome(work.id)}
                  aria-label="打开完整事项主页"
                  title="打开完整事项主页"
                  data-testid="work-stage-open-home"
                >
                  <ExternalLink size={13} />
                </button>
              )}
              {onClose && !inThread && (
                <button
                  type="button"
                  className="work-icon-btn"
                  onClick={onClose}
                  aria-label="关闭右侧详情抽屉"
                  title="关闭 (Esc)"
                  data-testid="work-stage-drawer-close"
                >
                  <X size={14} />
                </button>
              )}
            </div>
          )}
        </div>

        <div className="work-stage-tags">
          {headerMicroTags.map((tag) => (
            <span
              key={tag.key}
              className={tag.className}
              title={tag.title}
              data-testid={
                tag.isWorktree ? "work-stage-worktree-chip" : undefined
              }
            >
              {tag.isWorktree && <GitFork size={10} aria-hidden="true" />}
              <span>{tag.label}</span>
            </span>
          ))}
        </div>
      </header>

      {/* 2. Calm 5-Step Progress Indicator (Pure indicator; omitted when already shown in Thread StageBar) */}
      {!inThread && (
        <WorkStageBar
          work={work}
          variant="drawer"
          acceptanceChecks={acceptanceChecks}
          childrenWorks={childrenWorks}
          runsCount={runsCount}
        />
      )}

      {/* 3. Single Scrollable Body — Zero Nested Cards, Priority-Ordered Shared Sections */}
      <div
        ref={bodyRef}
        className="work-stage-body"
        data-selectable="true"
        data-select-scope="work-detail"
        onMouseUp={handleBodyMouseUp}
      >
        {feedbackNotice && (
          <div
            className={`work-notice-banner tone-${feedbackNotice.tone}`}
            role="status"
            data-testid="work-drawer-feedback-notice"
          >
            <span>{feedbackNotice.text}</span>
          </div>
        )}

        {/* Shared Integration / In-Place Commit Banner (1:1 parity with WorkItemHomeView) */}
        <WorkIntegrationStatusBanner
          work={work}
          compact
          isInPlaceGit={Boolean(
            supportsDiff &&
              !activeLeases.some((l) => l.isolationKind === "git_worktree"),
          )}
          busy={isBusy}
          commitInPlace={commitInPlace}
          commitMessage={commitMessage}
          onToggleCommitInPlace={setCommitInPlace}
          onChangeCommitMessage={setCommitMessage}
          onRetryLanding={() => {
            if (requiresApproveFriction(work, card)) {
              onRequestFriction("land_integration", work, card);
              return;
            }
            void onQuickAction({
              workId: work.id,
              action: "land_integration",
            });
          }}
          onConfirmInPlaceCommit={({ commitPaths, commitMessage: nextMsg }) => {
            if (commitPaths.length === 0) return;
            const trimmedMsg = nextMsg.trim();
            const opts = {
              commitInPlace: true as const,
              commitPaths,
              ...(trimmedMsg ? { commitMessage: trimmedMsg } : {}),
            };
            if (requiresApproveFriction(work, card)) {
              onRequestFriction("approve", work, card, opts);
              return;
            }
            void onQuickAction({
              workId: work.id,
              action: "approve",
              ...opts,
            });
          }}
          onSkipInPlaceCommit={() => {
            if (requiresApproveFriction(work, card)) {
              onRequestFriction("approve", work, card, { commitInPlace: false });
              return;
            }
            void onQuickAction({
              workId: work.id,
              action: "approve",
              commitInPlace: false,
            });
          }}
          onOpenFileDiff={
            onOpenFile || (onOpenWorkInspector && effectiveCwd)
              ? (relPath) => {
                  if (onOpenFile) {
                    onOpenFile({ rawPath: relPath });
                  } else if (onOpenWorkInspector && effectiveCwd) {
                    onOpenWorkInspector({
                      hostId: nodeId,
                      cwd: effectiveCwd,
                      project: work.projectKey ?? undefined,
                      tab: "diff",
                    });
                  }
                }
              : undefined
          }
          onEnterSession={
            primaryTakeoverSession && onSelectSession
              ? () => onSelectSession(primaryTakeoverSession.id, nodeId)
              : undefined
          }
        />

        {/* Flat Zero-Nesting Inline Decision Strip */}
        <WorkInlineDecisionStrip
          work={work}
          card={card}
          acceptanceChecks={acceptanceChecks}
          incomingBlockers={incomingBlockers}
          worksById={worksById}
          replacementWorkId={replacementWorkId}
          sessionPendingItems={pendingItems}
          boundTopLevelSessions={boundTopLevelSessions}
          rolesCatalog={effectiveRolesCatalog}
          supportsIsolatedCheckout={supportsIsolatedCheckout}
          hasConcurrentInPlaceWritePeer={hasConcurrentInPlaceWritePeer}
          showActions={!inThread}
          busy={isBusy}
          onApprove={
            resolveWorkInPlaceAwaitingState(work) ? undefined : handleApproveReview
          }
          onOpenSendBack={(mode) =>
            setSendBackModal({ open: true, mode, criterion: null })
          }
          onTransition={(nextStatus) =>
            void onQuickAction({
              workId: work.id,
              action: "transition",
              toStatus: nextStatus,
            })
          }
          onHandoffDispatch={
            onDispatchWork
              ? (opts) =>
                  onDispatchWork(
                    work,
                    opts?.cwd ?? effectiveCwd,
                    opts,
                  )
              : undefined
          }
          onOverrideBlock={(blockerWorkId) =>
            void onQuickAction({
              workId: work.id,
              action: "override_block",
              ...(blockerWorkId ? { blockerWorkId } : {}),
            })
          }
          onSelectWork={onSelectWork}
          onSelectSession={
            onSelectSession
              ? (sid) => onSelectSession(sid, nodeId)
              : undefined
          }
          onReawaken={() =>
            void onQuickAction({ workId: work.id, action: "reawaken" })
          }
          onOpenInherit={() => setInheritOpen((v) => !v)}
          onResolveConflict={(resolution) =>
            onRequestFriction("resolve_conflict", work, card, { resolution })
          }
        />

        {/* Inline Inherit Picker (triggered from terminal decision strip) */}
        {inheritOpen &&
          (work.status === "composted" || work.status === "superseded") && (
            <div className="work-inline-panel">
              <MetisSelect
                size="sm"
                className="work-select-input"
                ariaLabel="选择复用历史经验的目标事项"
                value={inheritTargetId}
                options={inheritOptions}
                onChange={(next) => setInheritTargetId(next)}
              />
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-primary"
                disabled={isBusy}
                onClick={() => void handleInheritSubmit()}
                data-testid="work-inherit-confirm-btn"
              >
                确认复用
              </button>
            </div>
          )}

        {/* First-Class Git Worktree Environment Card */}
        {worktreeCtx && (
          <section
            className="wk-worktree-env-card"
            data-testid="work-stage-worktree-section"
          >
            <div className="wk-worktree-env-head">
              <span className="wk-worktree-env-branch mono" title={worktreeCtx.worktreePath}>
                <GitFork size={12} aria-hidden="true" />
                <span className="is-truncate">{worktreeCtx.branchName}</span>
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
              {primaryTakeoverSession && onSelectSession && (
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-secondary"
                  onClick={openSessionTarget}
                  data-testid="work-wt-open-session"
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
                  data-testid="work-wt-open-diff"
                >
                  <FileDiff size={11} aria-hidden="true" />
                  <span>查看文件与 Diff</span>
                </button>
              )}
              {terminal && typeof bridge.removeWorkspaceWorktree === "function" && (
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-danger-soft"
                  onClick={() => setWorktreeRemoveOpen(true)}
                  data-testid="work-wt-recycle-btn"
                >
                  <Trash2 size={11} aria-hidden="true" />
                  <span>回收隔离 Worktree</span>
                </button>
              )}
            </div>
          </section>
        )}

        {/* Contextual Live Session Strip (only when not already inside the live thread) */}
        {!inThread && (isLiveRunning || primaryTakeoverSession?.status === "running") && (
          <LiveSessionMiniStrip
            session={primaryTakeoverSession ?? activeSession}
            rolesCatalog={effectiveRolesCatalog}
            liveSummary={liveExec?.summary}
            liveStateLabel={WORK_LIVE_EXECUTION_LABEL[liveState]}
            onOpenSession={openSessionTarget}
          />
        )}

        {/* Contextual Split Proposal Slot */}
        {splitProposal && (
          <section
            className="work-stage-proposal-box"
            data-testid="work-stage-split-proposal"
          >
            <div className="work-stage-section-head">
              <Sparkles size={12} aria-hidden="true" />
              <span>拆解方案待确认（{splitProposal.children.length} 个子事项）</span>
            </div>
            {splitProposal.summary && (
              <p className="work-stage-proposal-summary">
                {splitProposal.summary}
              </p>
            )}
            <ul className="work-stage-proposal-list">
              {splitProposal.children.map((ch, idx) => (
                <li key={ch.tempId ?? `${ch.title}-${idx}`}>
                  <span className="work-stage-proposal-idx tnum">
                    {idx + 1}.
                  </span>
                  <span>{ch.title}</span>
                </li>
              ))}
            </ul>
            <button
              type="button"
              className="work-btn work-btn-sm work-btn-primary"
              disabled={isBusy}
              onClick={() =>
                void onQuickAction({
                  workId: work.id,
                  action: "materialize_split",
                  proposal: splitProposal,
                })
              }
              data-testid="work-materialize-split-btn"
            >
              <Check size={12} aria-hidden="true" />
              <span>✓ 批准方案并物化子卡</span>
            </button>
          </section>
        )}

        {/* Contextual Intake Triage Slot */}
        {hasActionableTriage && intakeTriage && onTriageWork && (
          <section
            className="work-stage-triage-box"
            data-testid="work-stage-triage-slot"
          >
            <div className="work-stage-section-head">
              <Sparkles size={12} aria-hidden="true" />
              <span>
                {intakeTriage.state === "suggested_merge"
                  ? "检测到相似事项，建议合并"
                  : intakeTriage.state === "suggested_conflict"
                    ? "检测到可能冲突的方案"
                    : "入库整理建议"}
              </span>
            </div>
            {intakeTriage.summary && (
              <p className="work-stage-proposal-summary">
                {intakeTriage.summary}
              </p>
            )}
            <div className="work-stage-triage-actions">
              {intakeTriage.state === "suggested_merge" &&
                intakeTriage.candidateWorkId && (
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-primary"
                    disabled={isBusy}
                    onClick={() =>
                      void onTriageWork({
                        workId: work.id,
                        action: "accept_merge",
                        targetWorkId: intakeTriage.candidateWorkId,
                      })
                    }
                    data-testid="work-triage-accept-merge"
                  >
                    合并到「{intakeTriage.candidateTitle ?? "候选事项"}」
                  </button>
                )}
              {intakeTriage.state === "suggested_conflict" &&
                intakeTriage.candidateWorkId && (
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-danger-soft"
                    disabled={isBusy}
                    onClick={() =>
                      void onTriageWork({
                        workId: work.id,
                        action: "accept_conflict",
                        targetWorkId: intakeTriage.candidateWorkId,
                      })
                    }
                    data-testid="work-triage-accept-conflict"
                  >
                    标记方案分歧
                  </button>
                )}
              {intakeTriage.state === "triaged" &&
                intakeTriage.suggestedProjectKey &&
                !work.projectKey && (
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-secondary"
                    disabled={isBusy}
                    onClick={() =>
                      void onTriageWork({
                        workId: work.id,
                        action: "assign_project",
                        projectKey: intakeTriage.suggestedProjectKey,
                      })
                    }
                    data-testid="work-triage-assign-project"
                  >
                    归入 {intakeTriage.suggestedProjectKey}
                  </button>
                )}
              {intakeTriage.state === "triaged" && (
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-primary"
                  disabled={isBusy}
                  onClick={() =>
                    void onTriageWork({
                      workId: work.id,
                      action: "promote_ready",
                    })
                  }
                  data-testid="work-triage-promote-ready"
                >
                  设为就绪
                </button>
              )}
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-ghost"
                disabled={isBusy}
                onClick={() =>
                  void onTriageWork({
                    workId: work.id,
                    action: "dismiss",
                  })
                }
                data-testid="work-triage-dismiss"
              >
                忽略建议
              </button>
            </div>
          </section>
        )}

        {/* Stage-Aware Priority-Ordered Shared Sections */}
        {sectionOrder.map((secKey) => renderOrderedSection(secKey))}

        {/* Test Proofs & Seamful Blindspots */}
        {card.l2.testProofs.length > 0 && (
          <section className="wk-section">
            <div className="wk-sec-head">
              <span className="wk-sec-title">验证回执</span>
            </div>
            <div className="work-proofs-list">
              {card.l2.testProofs.map((proof) => (
                <div key={proof.label} className="work-proof-row">
                  <span className={`work-proof-dot status-${proof.status}`} />
                  <span className="work-proof-label mono">{proof.label}</span>
                  <span className="work-proof-summary">{proof.summary}</span>
                </div>
              ))}
            </div>
          </section>
        )}

        {card.l2.seamfulBlindspots.length > 0 && (
          <div className="work-blindspot-callout">
            <div className="work-blindspot-head">
              <AlertTriangle size={12} aria-hidden="true" />
              <span>显式盲区与待核验边界</span>
            </div>
            <ul>
              {card.l2.seamfulBlindspots.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        )}

        {/* Inline Add Artifact Form (triggered from ··· menu) */}
        {artifactFormOpen && (
          <div className="work-inline-panel stacked">
            <div className="work-inline-row">
              <MetisSelect
                size="xs"
                className="work-select-mini"
                ariaLabel="产物类型"
                value={artifactKind}
                options={artifactKindOptions}
                onChange={(next) => setArtifactKind(next as WorkArtifactKind)}
              />
              <input
                type="text"
                className="work-text-input"
                placeholder="标题（例如：弱网重连策略记录）"
                value={artifactTitle}
                onChange={(e) => setArtifactTitle(e.target.value)}
              />
            </div>
            <textarea
              className="work-textarea"
              rows={2}
              placeholder="详细内容（支持 Markdown）"
              value={artifactContent}
              onChange={(e) => setArtifactContent(e.target.value)}
            />
            <div className="work-inline-row end">
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-ghost"
                onClick={() => setArtifactFormOpen(false)}
              >
                取消
              </button>
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-primary"
                disabled={isBusy || !artifactTitle.trim()}
                onClick={() => void handleArtifactSubmit()}
              >
                保存产物
              </button>
            </div>
          </div>
        )}

        {/* Inline Mount Directory Form (triggered from ··· menu) */}
        {mountFormOpen && (
          <div className="work-inline-panel stacked">
            <div className="work-inline-row">
              <MetisSelect
                size="xs"
                className="work-select-mini"
                ariaLabel="工作区类型"
                value={mountDriver}
                options={mountDriverOptions}
                onChange={(next) =>
                  setMountDriver(next as WorkWorkspaceDriverKind)
                }
              />
              <input
                type="text"
                className="work-text-input mono"
                placeholder="输入目录路径（如 ~/project/metis）"
                value={mountPath}
                onChange={(e) => setMountPath(e.target.value)}
              />
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-primary"
                disabled={isBusy || !mountPath.trim()}
                onClick={() => void handleMountSubmit()}
              >
                挂载
              </button>
            </div>
            {hostWorkspaces.length > 0 && (
              <div className="work-quick-paths">
                {hostWorkspaces.slice(0, 4).map((ws) => (
                  <button
                    key={ws.id}
                    type="button"
                    className="work-path-chip mono"
                    onClick={() => {
                      setMountPath(ws.cwd);
                      setMountDriver(ws.isGitRepo ? "git" : "folder");
                    }}
                  >
                    {ws.project}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {selectionPop && onOpenAsk && (
          <SelectionPopover
            rect={selectionPop.rect}
            boundsRect={bodyRef.current?.getBoundingClientRect() ?? null}
            actions={[
              {
                id: "ask-qa",
                label: "就地追问",
                primary: true,
                icon: <MessageSquareText size={12} />,
                onSelect: () => {
                  const snippet = selectionPop.text;
                  setSelectionPop(null);
                  onOpenAsk(work, {
                    sourceKind: "card",
                    label: selectionPop.label,
                    excerpt: snippet,
                  });
                },
              },
            ]}
            onDismiss={() => setSelectionPop(null)}
            testId="work-selection-popover"
          />
        )}
      </div>

      {/* 4. Single Clean Action Footer (omitted in thread dock; top header owns expand-to-home) */}
      {!inThread && (
      <footer className="work-stage-footer" data-testid="work-stage-footer">
        {
          (() => {
            const drawerAction = resolveWorkStagePrimaryAction({
              work,
              boundTopLevelSessions,
              rolesCatalog: effectiveRolesCatalog,
              isConflict,
              supportsIsolatedCheckout,
              hasConcurrentInPlaceWritePeer,
              surface: "surface",
            });
            const triggerDrawerHandoff = (
              roleId: "orchestrator" | "planner" | "explorer" = "orchestrator",
            ) => {
              if (!onDispatchWork) {
                if (roleId === "orchestrator") {
                  void onQuickAction({
                    workId: work.id,
                    action: "transition",
                    toStatus: work.status === "shaping" ? "plan_review" : "active",
                  });
                }
                return;
              }
              const includeExplicitIsolation =
                roleId === "orchestrator" && supportsIsolatedCheckout;
              const useIso = includeExplicitIsolation && footerIsolateChecked;
              void onDispatchWork(work, effectiveCwd, {
                roleId,
                ...(includeExplicitIsolation
                  ? {
                      isolation: useIso ? "isolated" : "in_place",
                      createWorktree: useIso,
                    }
                  : {}),
                ...(primaryTakeoverSession
                  ? { handoffFromSessionId: primaryTakeoverSession.id }
                  : {}),
                openSessionAfterDispatch: true,
              });
            };

            return (
              <>
                <div className="work-stage-footer-primary">
                  {drawerAction.kind === "handoff_execute" ||
                  drawerAction.kind === "retry_execute" ? (
                    <>
                      {drawerAction.supportsIsolationToggle && onDispatchWork && (
                        <label
                          className={`wk-inline-iso-chip${
                            footerIsolateChecked ? " is-checked" : ""
                          }${hasConcurrentInPlaceWritePeer ? " is-recommended" : ""}`}
                          title={
                            hasConcurrentInPlaceWritePeer
                              ? "同仓已有运行中的写任务，建议开启隔离分支"
                              : "在独立 Git Worktree 中执行，不干扰当前工作树"
                          }
                          data-testid="work-stage-footer-isolation-toggle"
                        >
                          <MetisCheckbox
                            checked={footerIsolateChecked}
                            onChange={(checked) =>
                              setFooterIsolateChecked(checked)
                            }
                            ariaLabel="隔离分支"
                          />
                          <GitBranch size={10} aria-hidden="true" />
                          <span>隔离分支</span>
                        </label>
                      )}
                      <button
                        type="button"
                        className="work-btn work-btn-sm work-btn-primary"
                        disabled={isBusy || (!onDispatchWork && work.status === "ready")}
                        onClick={() =>
                          triggerDrawerHandoff(
                            drawerAction.targetRoleId ?? "orchestrator",
                          )
                        }
                        data-testid={`work-card-primary-${work.id}`}
                      >
                        {drawerAction.kind === "retry_execute" ? (
                          <RefreshCw size={11} aria-hidden="true" />
                        ) : (
                          <Play size={11} aria-hidden="true" />
                        )}
                        <span>{drawerAction.label}</span>
                      </button>
                      {drawerAction.secondaryKind === "enter_session" &&
                        drawerAction.secondarySessionId &&
                        onSelectSession && (
                          <button
                            type="button"
                            className="work-btn work-btn-xs work-btn-secondary"
                            onClick={() =>
                              onSelectSession(drawerAction.secondarySessionId!, nodeId)
                            }
                            data-testid="work-stage-secondary-session"
                          >
                            <span>{drawerAction.secondaryLabel}</span>
                          </button>
                        )}
                      {drawerAction.secondaryKind === "submit_review" && (
                        <button
                          type="button"
                          className="work-btn work-btn-sm work-btn-secondary"
                          disabled={isBusy}
                          onClick={() =>
                            void onQuickAction({
                              workId: work.id,
                              action: "transition",
                              toStatus: drawerAction.targetStatus ?? "review",
                            })
                          }
                          data-testid="work-stage-action-submit-review"
                        >
                          {drawerAction.secondaryLabel ?? "提交验收"}
                        </button>
                      )}
                    </>
                  ) : drawerAction.kind === "start_planning" ? (
                    onDispatchWork ? (
                      <>
                        <button
                          type="button"
                          className="work-btn work-btn-sm work-btn-primary"
                          disabled={isBusy}
                          onClick={() => triggerDrawerHandoff("planner")}
                          data-testid={`work-card-primary-${work.id}`}
                        >
                          <Play size={11} aria-hidden="true" />
                          <span>{drawerAction.label}</span>
                        </button>
                        {drawerAction.secondaryKind === "submit_review" ? (
                          <button
                            type="button"
                            className="work-btn work-btn-xs work-btn-secondary"
                            disabled={isBusy}
                            onClick={() =>
                              void onQuickAction({
                                workId: work.id,
                                action: "transition",
                                toStatus: drawerAction.targetStatus ?? "plan_review",
                              })
                            }
                            data-testid="work-stage-action-submit-review"
                          >
                            <span>{drawerAction.secondaryLabel ?? "提交方案评审"}</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="work-btn work-btn-xs work-btn-secondary"
                            disabled={isBusy}
                            onClick={() => triggerDrawerHandoff("orchestrator")}
                            data-testid="work-stage-direct-handoff"
                          >
                            <span>{drawerAction.secondaryLabel ?? "直接移交执行"}</span>
                          </button>
                        )}
                      </>
                    ) : (
                      <button
                        type="button"
                        className="work-btn work-btn-sm work-btn-primary"
                        disabled={isBusy}
                        onClick={() =>
                          void onQuickAction({
                            workId: work.id,
                            action: "transition",
                            toStatus: drawerAction.targetStatus ?? "plan_review",
                          })
                        }
                        data-testid={`work-card-primary-${work.id}`}
                      >
                        <span>{drawerAction.secondaryLabel ?? "提交方案评审"}</span>
                      </button>
                    )
                  ) : drawerAction.kind === "enter_session" &&
                    drawerAction.sessionId &&
                    onSelectSession ? (
                    <>
                      <button
                        type="button"
                        className="work-btn work-btn-sm work-btn-primary"
                        onClick={() =>
                          onSelectSession(drawerAction.sessionId!, nodeId)
                        }
                        title={`进入顶层主对话：${primaryTakeoverSession?.title ?? ""}`}
                        data-testid="work-stage-enter-main-session"
                      >
                        <span>{drawerAction.label}</span>
                      </button>
                      {drawerAction.secondaryKind === "handoff_execute" &&
                        onDispatchWork && (
                          <button
                            type="button"
                            className="work-btn work-btn-xs work-btn-secondary"
                            disabled={isBusy}
                            onClick={() =>
                              triggerDrawerHandoff(
                                drawerAction.secondaryTargetRoleId ?? "orchestrator",
                              )
                            }
                            data-testid={`work-card-primary-${work.id}`}
                          >
                            <span>{drawerAction.secondaryLabel}</span>
                          </button>
                        )}
                      {drawerAction.secondaryKind === "retry_execute" &&
                        onDispatchWork && (
                          <button
                            type="button"
                            className="work-btn work-btn-xs work-btn-secondary"
                            disabled={isBusy}
                            onClick={() =>
                              triggerDrawerHandoff(
                                drawerAction.secondaryTargetRoleId ?? "orchestrator",
                              )
                            }
                          >
                            <RefreshCw size={11} aria-hidden="true" />
                            <span>{drawerAction.secondaryLabel}</span>
                          </button>
                        )}
                    </>
                  ) : drawerAction.kind === "submit_review" ? (
                    <>
                      <button
                        type="button"
                        className="work-btn work-btn-sm work-btn-primary"
                        disabled={isBusy}
                        onClick={() =>
                          void onQuickAction({
                            workId: work.id,
                            action: "transition",
                            toStatus: drawerAction.targetStatus ?? "plan_review",
                          })
                        }
                        data-testid={`work-card-primary-${work.id}`}
                      >
                        <span>{drawerAction.label}</span>
                      </button>
                      {drawerAction.secondaryKind === "enter_session" &&
                        drawerAction.secondarySessionId &&
                        onSelectSession && (
                          <button
                            type="button"
                            className="work-btn work-btn-xs work-btn-secondary"
                            onClick={() =>
                              onSelectSession(drawerAction.secondarySessionId!, nodeId)
                            }
                            data-testid="work-stage-enter-main-session"
                          >
                            <span>{drawerAction.secondaryLabel}</span>
                          </button>
                        )}
                    </>
                  ) : drawerAction.kind === "resolve_conflict" ? (
                    <button
                      type="button"
                      className="work-btn work-btn-sm work-btn-danger-soft"
                      disabled={isBusy}
                      onClick={() => handleApproveReview()}
                      data-testid={`work-card-primary-${work.id}`}
                    >
                      解决分歧
                    </button>
                  ) : drawerAction.kind === "approve" ? (
                    <>
                      {work.status === "plan_review" &&
                        drawerAction.supportsIsolationToggle && (
                          <label
                            className={`wk-inline-iso-chip${
                              footerIsolateChecked ? " is-checked" : ""
                            }${hasConcurrentInPlaceWritePeer ? " is-recommended" : ""}`}
                            title="默认新建隔离 Git Worktree 执行，互不干扰；取消则原地共享工作树"
                            data-testid="work-stage-footer-isolation-toggle"
                          >
                            <MetisCheckbox
                              checked={footerIsolateChecked}
                              onChange={(checked) =>
                                setFooterIsolateChecked(checked)
                              }
                              ariaLabel="新建隔离分支"
                            />
                            <GitBranch size={10} aria-hidden="true" />
                            <span>新建隔离分支</span>
                          </label>
                        )}
                      {!resolveWorkInPlaceAwaitingState(work) && (
                        <button
                          type="button"
                          className="work-btn work-btn-sm work-btn-primary"
                          disabled={isBusy}
                          onClick={() => handleApproveReview()}
                          data-testid={`work-card-primary-${work.id}`}
                        >
                          <Check size={12} aria-hidden="true" />
                          <span>{drawerAction.label || "确认通过"}</span>
                        </button>
                      )}
                      {drawerAction.secondaryKind === "send_back" && (
                        <button
                          type="button"
                          className="work-btn work-btn-xs work-btn-secondary"
                          disabled={isBusy}
                          onClick={() =>
                            setSendBackModal({
                              open: true,
                              mode: "shaping",
                              criterion: null,
                            })
                          }
                          data-testid="work-stage-footer-send-back"
                        >
                          <span>{drawerAction.secondaryLabel ?? "退回重议"}</span>
                        </button>
                      )}
                      {drawerAction.secondaryKind === "enter_session" &&
                        drawerAction.secondarySessionId &&
                        onSelectSession && (
                          <button
                            type="button"
                            className="work-btn work-btn-xs work-btn-secondary"
                            onClick={() =>
                              onSelectSession(drawerAction.secondarySessionId!, nodeId)
                            }
                            data-testid="work-stage-enter-main-session"
                          >
                            <span>{drawerAction.secondaryLabel}</span>
                          </button>
                        )}
                    </>
                  ) : drawerAction.kind === "auditing_status" ? (
                    <>
                      <span
                        className="wk-tag tone-accent wk-auditing-badge"
                        data-testid="work-stage-footer-auditing"
                      >
                        {drawerAction.label}
                      </span>
                      {drawerAction.secondaryKind === "enter_session" &&
                        drawerAction.secondarySessionId &&
                        onSelectSession && (
                          <button
                            type="button"
                            className="work-btn work-btn-xs work-btn-secondary"
                            onClick={() =>
                              onSelectSession(drawerAction.secondarySessionId!, nodeId)
                            }
                            data-testid="work-stage-footer-open-audit"
                          >
                            <span>{drawerAction.secondaryLabel}</span>
                          </button>
                        )}
                    </>
                  ) : drawerAction.kind === "override_block" ? (
                    <button
                      type="button"
                      className="work-btn work-btn-sm work-btn-primary"
                      disabled={isBusy}
                      onClick={() =>
                        void onQuickAction({
                          workId: work.id,
                          action: "override_block",
                          ...(incomingBlockers[0]
                            ? { blockerWorkId: incomingBlockers[0].fromId }
                            : {}),
                        })
                      }
                      data-testid={`work-card-primary-${work.id}`}
                    >
                      忽略误阻塞
                    </button>
                  ) : drawerAction.kind === "reawaken" ? (
                    <button
                      type="button"
                      className="work-btn work-btn-sm work-btn-secondary"
                      disabled={isBusy}
                      onClick={() =>
                        void onQuickAction({ workId: work.id, action: "reawaken" })
                      }
                      data-testid={`work-card-primary-${work.id}`}
                    >
                      <RotateCcw size={11} aria-hidden="true" />
                      <span>立即唤醒</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="work-btn work-btn-sm work-btn-secondary"
                      disabled={isBusy}
                      onClick={() =>
                        void onQuickAction({
                          workId: work.id,
                          action: "reopen",
                          toStatus: "ready",
                        })
                      }
                      data-testid={`work-card-primary-${work.id}`}
                    >
                      <RotateCcw size={11} aria-hidden="true" />
                      <span>重新打开</span>
                    </button>
                  )}
                </div>

                {/* Overflow ··· Menu for Low-Frequency Operations */}
            <div className="work-stage-more-wrap" ref={moreMenuRef}>
              <button
                type="button"
                className="work-icon-btn"
                aria-label="更多事项操作"
                aria-expanded={moreMenuOpen}
                aria-haspopup="menu"
                onClick={() => setMoreMenuOpen((v) => !v)}
                data-testid="work-stage-more-btn"
              >
                <MoreHorizontal size={14} />
              </button>

              {moreMenuOpen && (
                <div
                  className="work-stage-more-menu"
                  role="menu"
                  data-testid="work-stage-more-menu"
                >
                  <div className="work-stage-menu-group-label">自治模式</div>
                  <div className="work-stage-autonomy-row">
                    {AUTONOMY_ORDER.map((level) => (
                      <button
                        key={level}
                        type="button"
                        role="menuitemradio"
                        aria-checked={work.autonomy === level}
                        className={`work-stage-autonomy-btn${
                          work.autonomy === level ? " is-active" : ""
                        }`}
                        disabled={isBusy}
                        onClick={() => void handleCycleAutonomy(level)}
                      >
                        {WORK_AUTONOMY_LABEL[level]}
                      </button>
                    ))}
                  </div>
                  <div className="work-stage-menu-sep" />
                  {onOpenAsk && (
                    <button
                      type="button"
                      role="menuitem"
                      className="work-stage-menu-item"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        onOpenAsk(work);
                      }}
                    >
                      <MessageSquareText size={12} aria-hidden="true" />
                      <span>问 Metis / 追问</span>
                    </button>
                  )}
                  <button
                    type="button"
                    role="menuitem"
                    className="work-stage-menu-item"
                    onClick={() => {
                      setMoreMenuOpen(false);
                      setArtifactFormOpen((v) => !v);
                    }}
                  >
                    <FilePlus2 size={12} aria-hidden="true" />
                    <span>添加产物 / 教训</span>
                  </button>
                  {work.workspaceMountId ? (
                    <button
                      type="button"
                      role="menuitem"
                      className="work-stage-menu-item"
                      disabled={isBusy}
                      onClick={() => {
                        setMoreMenuOpen(false);
                        void onMountWorkspace(work.id, "unmount");
                      }}
                    >
                      <FolderMinus size={12} aria-hidden="true" />
                      <span>卸载目录</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      role="menuitem"
                      className="work-stage-menu-item"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        setMountFormOpen((v) => !v);
                      }}
                    >
                      <FolderGit2 size={12} aria-hidden="true" />
                      <span>挂载工作目录</span>
                    </button>
                  )}
                  {onOpenHome && (
                    <button
                      type="button"
                      role="menuitem"
                      className="work-stage-menu-item"
                      onClick={() => {
                        setMoreMenuOpen(false);
                        onOpenHome(work.id);
                      }}
                    >
                      <ExternalLink size={12} aria-hidden="true" />
                      <span>打开完整主页</span>
                    </button>
                  )}
                  {!terminal && (
                    <>
                      <div className="work-stage-menu-sep" />
                      <button
                        type="button"
                        role="menuitem"
                        className="work-stage-menu-item"
                        disabled={isBusy}
                        onClick={() => {
                          setMoreMenuOpen(false);
                          onRequestFriction("supersede", work, card);
                        }}
                      >
                        <RotateCcw size={12} aria-hidden="true" />
                        <span>替换为新方案</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="work-stage-menu-item is-danger"
                        disabled={isBusy}
                        onClick={() => {
                          setMoreMenuOpen(false);
                          onRequestFriction("compost", work, card);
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
              </>
            );
          })()
        }
      </footer>
      )}

      {/* Unified 2-way Send-Back Modal */}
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
            worktreeBusySessions[0] && onSelectSession
              ? () => {
                  setWorktreeRemoveOpen(false);
                  onSelectSession(worktreeBusySessions[0]!.id, nodeId);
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
              setFeedbackNotice({
                tone: "info",
                text: `已回收隔离 Worktree (${worktreeCtx.branchName})`,
              });
            }
            return res;
          }}
          onClose={() => setWorktreeRemoveOpen(false)}
        />
      )}
    </aside>
  );
}

/** Backward-compatible symbol alias retained for existing callers/tests. */
export const WorkGlassCard = WorkStageDrawer;
