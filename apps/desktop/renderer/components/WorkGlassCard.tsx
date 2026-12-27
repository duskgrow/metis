import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Archive,
  ArrowUpRight,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  FileDiff,
  FilePlus2,
  FileText,
  FolderGit2,
  FolderMinus,
  GitMerge,
  MessageSquareText,
  MoreHorizontal,
  Play,
  RefreshCw,
  RotateCcw,
  SkipForward,
  Sparkles,
  Sprout,
  X,
} from "lucide-react";
import { formatDurationMs } from "@metis/client-core/presentation";
import type { WorkIntakeTriageMetadataDto } from "@metis/protocol/work";
import { useMetisBridge } from "../bridge/context";
import { buildSafeImageDataUrl } from "../bridge/media-attachments";
import type { ParsedFileReference } from "../bridge/path-utils";
import { deriveDesktopSubagentPresentation } from "../bridge/subagent-presentation";
import type {
  ApprovalDecision,
  BridgePendingInteractionDto,
  ElicitationReplyPayload,
  SessionItem,
  WorkActionArtifactInputDto,
  WorkActionRequest,
  WorkArtifactDto,
  WorkArtifactId,
  WorkArtifactKind,
  WorkArtifactReadResponse,
  WorkAskQuoteContextDto,
  WorkAutonomyLevel,
  WorkConflictResolution,
  WorkDecayingReviewRating,
  WorkDecompositionProposalDto,
  WorkDetailResponse,
  WorkEdgeDto,
  WorkGlassBoxCardDto,
  WorkId,
  WorkLifeCheckInOutcome,
  WorkRecordDto,
  WorkStatus,
  WorkTriageRequest,
  WorkWorkspaceDriverKind,
  WorkspaceEntry,
} from "../bridge/types";
import { DeliverablesCard } from "./DeliverablesCard";
import { MarkdownBody } from "./MarkdownBody";
import { PendingEnvelopeCard } from "./PendingEnvelopeCard";
import { SelectionPopover } from "./SelectionPopover";
import { useLiveElapsedMs } from "./useLiveElapsedMs";
import { WorkStatusMark } from "./WorkStatusMark";
import { MAX_SNIPPET_CHARS, getSelectionRect } from "./selection-utils";
import {
  MEDIA_ARTIFACT_PREVIEW_MAX_BYTES,
  WORK_ARTIFACT_KIND_LABEL,
  WORK_AUTONOMY_LABEL,
  WORK_CADENCE_LABEL,
  WORK_ISOLATION_LABEL,
  WORK_LIVE_EXECUTION_LABEL,
  WORK_MAINLINE_STAGES,
  WORK_RISK_LABEL,
  WORK_STAGE_SHORT_LABEL,
  WORK_STATUS_LABEL,
  buildDeliverablesFromSemanticDiff,
  formatFsrsSummary,
  formatLifeRhythmSummary,
  formatRelativeIso,
  formatWorkEdgeSourceLabel,
  formatWorkRoleLabel,
  isEvolutionMetaWork,
  isWorkTerminal,
  resolveMainlineStageIndex,
  type WorkMainlineStage,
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
  readonly effectiveCwd?: string;
  readonly codeWorkspaceEnabled?: boolean;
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
  ) => Promise<boolean | void> | void;
  readonly onDispatchWork?: (work: WorkRecordDto, cwd?: string) => Promise<void>;
  readonly onTriageWork?: (req: WorkTriageRequest) => Promise<void>;
  readonly onUpdateWork?: (patch: {
    readonly workId: WorkId;
    readonly autonomy?: WorkAutonomyLevel;
    readonly traits?: Readonly<Record<string, unknown>>;
  }) => Promise<void>;
  readonly onLifeCheckIn?: (
    workId: WorkId,
    outcome: WorkLifeCheckInOutcome,
  ) => Promise<void>;
  readonly onRequestFriction: (
    action: "approve" | "compost" | "supersede" | "resolve_conflict",
    work: WorkRecordDto,
    card: WorkGlassBoxCardDto,
    opts?: { readonly resolution?: WorkConflictResolution },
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
}

const FSRS_BUTTONS: ReadonlyArray<{
  readonly rating: WorkDecayingReviewRating;
  readonly label: string;
  readonly tone: string;
}> = [
  { rating: "again", label: "忘了", tone: "danger" },
  { rating: "hard", label: "吃力", tone: "warn" },
  { rating: "good", label: "记住了", tone: "ok" },
  { rating: "easy", label: "秒答", tone: "accent" },
];

const ADD_ARTIFACT_KINDS: readonly WorkArtifactKind[] = [
  "lesson",
  "decision",
  "note",
  "spec",
  "proof",
  "review",
];

const AUTONOMY_ORDER: readonly WorkAutonomyLevel[] = ["off", "observe", "auto"];

interface StageArtifactDisplayItem {
  readonly id: WorkArtifactId;
  readonly kind: WorkArtifactKind;
  readonly title: string;
  readonly stage: WorkMainlineStage;
  readonly originRoleId?: string | null;
  readonly mimeType?: string | null;
  readonly l1Summary?: string;
  readonly createdAt?: string;
}

export function resolveArtifactMainlineStage(
  stage: WorkStatus | null | undefined,
  kind: WorkArtifactKind,
  fallbackWorkStatus: WorkStatus,
): WorkMainlineStage {
  if (
    stage === "shaping" ||
    stage === "ready" ||
    stage === "active" ||
    stage === "review" ||
    stage === "done"
  ) {
    return stage;
  }
  if (kind === "spec" || kind === "decision") return "shaping";
  if (kind === "diff" || kind === "proof") return "active";
  if (kind === "review") return "review";
  if (
    fallbackWorkStatus === "shaping" ||
    fallbackWorkStatus === "ready" ||
    fallbackWorkStatus === "active" ||
    fallbackWorkStatus === "review" ||
    fallbackWorkStatus === "done"
  ) {
    return fallbackWorkStatus;
  }
  return fallbackWorkStatus === "blocked" ? "active" : "done";
}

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
  liveSummary,
  liveStateLabel,
  onOpenSession,
}: {
  readonly session?: SessionItem | null;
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
    formatWorkRoleLabel(session?.roleId) ||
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
  effectiveCwd: propEffectiveCwd,
  codeWorkspaceEnabled = true,
  busy = false,
  refreshSeq = 0,
  onClose,
  onOpenHome,
  onSelectWork,
  onSelectSession,
  onOpenSubagent,
  onOpenWorkInspector,
  onQuickAction,
  onDispatchWork,
  onTriageWork,
  onUpdateWork,
  onLifeCheckIn,
  onRequestFriction,
  onMountWorkspace,
  onInheritHeritage,
  onResolveWorkPending,
  onResolveApproval,
  onAnswerQuestion,
  onRespondElicitation,
  onDeferPending,
  onOpenAsk,
  onOpenFile,
}: WorkStageDrawerProps) {
  const { bridge } = useMetisBridge();
  const [detail, setDetail] = useState<WorkDetailResponse | null>(null);
  const [inspectedStage, setInspectedStage] = useState<WorkMainlineStage | "all">("all");
  const [expandedArtId, setExpandedArtId] = useState<WorkArtifactId | null>(null);
  const [artifactReadMap, setArtifactReadMap] = useState<
    Record<string, WorkArtifactReadResponse>
  >({});
  const [artifactLoadingId, setArtifactLoadingId] =
    useState<WorkArtifactId | null>(null);
  const [artifactErrorMap, setArtifactErrorMap] = useState<
    Record<string, string>
  >({});

  // Inline micro-forms
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [redirectOpen, setRedirectOpen] = useState(false);
  const [redirectNote, setRedirectNote] = useState("");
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
    setInspectedStage("all");
    setExpandedArtId(null);
    setMoreMenuOpen(false);
    setRedirectOpen(false);
    setRedirectNote("");
    setArtifactFormOpen(false);
    setMountFormOpen(false);
    setInheritOpen(false);
    setSelectionPop(null);
  }, [propWork.id]);

  // Sync mount form defaults cleanly when host or hostWorkspaces change (without clobbering active typing on the same host)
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

  // Lazily fetch rich WorkDetailResponse (artifacts, edges, runs, leases, mount)
  useEffect(() => {
    if (!nodeId || !propWork.id || !bridge.getWorkDetail) {
      setDetail(null);
      return;
    }
    let active = true;
    void bridge
      .getWorkDetail(nodeId, propWork.id)
      .then((res) => {
        if (!active) return;
        if (res.ok && res.detail && res.detail.work.id === propWork.id) {
          setDetail(res.detail);
        }
      })
      .catch(() => {
        // Non-fatal: drawer already renders cleanly from propWork + propCard
      });
    return () => {
      active = false;
    };
  }, [bridge, nodeId, propWork.id, propWork.revision, refreshSeq]);

  const activeDetail =
    detail && detail.work.id === propWork.id ? detail : null;
  const work = activeDetail?.work ?? propWork;
  const candidateCard =
    activeDetail?.card &&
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
  const acceptanceList = work.acceptance ?? [];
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

  const effectiveCwd = useMemo(() => {
    const fromDetail =
      activeDetail?.linkedCwd?.trim() || activeDetail?.mount?.rootPath?.trim();
    if (fromDetail) return fromDetail;
    const leasePath = (activeDetail?.leases ?? work.activeLeases ?? []).find(
      (l) => l.status === "active" && l.checkoutPath?.trim(),
    )?.checkoutPath?.trim();
    if (leasePath) return leasePath;
    if (propEffectiveCwd?.trim()) return propEffectiveCwd.trim();
    if (work.projectKey) {
      const matched = hostWorkspaces.find(
        (ws) =>
          ws.project.toLowerCase() === work.projectKey!.toLowerCase() ||
          ws.cwd === work.projectKey,
      );
      if (matched?.cwd?.trim()) return matched.cwd.trim();
    }
    const boundCwd = boundSessions.find((s) => s.cwd?.trim())?.cwd?.trim();
    if (boundCwd) return boundCwd;
    return undefined;
  }, [
    activeDetail?.leases,
    activeDetail?.linkedCwd,
    activeDetail?.mount?.rootPath,
    boundSessions,
    hostWorkspaces,
    propEffectiveCwd,
    work.activeLeases,
    work.projectKey,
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
      const matchedWs = hostWorkspaces.find((ws) => ws.cwd === effectiveCwd);
      if (matchedWs) return matchedWs.isGitRepo === true;
    }
    return false;
  }, [
    activeDetail?.mount,
    activeDetail?.workspaceCapabilities?.supportsDiff,
    effectiveCwd,
    hostWorkspaces,
  ]);

  const stageArtifacts = useMemo<readonly StageArtifactDisplayItem[]>(() => {
    if (activeDetail && activeDetail.artifacts.length > 0) {
      return activeDetail.artifacts.map((art: WorkArtifactDto) => ({
        id: art.id,
        kind: art.kind,
        title: art.title?.trim() || `${WORK_ARTIFACT_KIND_LABEL[art.kind]}文档`,
        stage: resolveArtifactMainlineStage(art.stage, art.kind, work.status),
        originRoleId: art.originRoleId,
        mimeType: art.mimeType,
        l1Summary: art.l1Summary,
        createdAt: art.createdAt,
      }));
    }
    return card.l3.artifactRefs.map((ref) => ({
      id: ref.artifactId,
      kind: ref.kind,
      title: ref.title?.trim() || `${WORK_ARTIFACT_KIND_LABEL[ref.kind]}文档`,
      stage: resolveArtifactMainlineStage(ref.stage, ref.kind, work.status),
      originRoleId: ref.originRoleId,
      mimeType: ref.mimeType,
    }));
  }, [activeDetail, card.l3.artifactRefs, work.status]);

  const stageArtifactCounts = useMemo(() => {
    const counts: Record<WorkMainlineStage, number> = {
      shaping: 0,
      ready: 0,
      active: 0,
      review: 0,
      done: 0,
    };
    for (const art of stageArtifacts) {
      counts[art.stage] += 1;
    }
    return counts;
  }, [stageArtifacts]);

  const visibleArtifacts = useMemo(() => {
    if (inspectedStage === "all") return stageArtifacts;
    return stageArtifacts.filter((a) => a.stage === inspectedStage);
  }, [inspectedStage, stageArtifacts]);

  const loadArtifactContent = useCallback(
    async (artId: WorkArtifactId, kind?: WorkArtifactKind) => {
      if (!bridge.readWorkArtifact || !nodeId) {
        setArtifactErrorMap((prev) => ({
          ...prev,
          [artId]: "当前桥接不支持读取文档全文",
        }));
        return;
      }
      setArtifactLoadingId(artId);
      setArtifactErrorMap((prev) => {
        if (!prev[artId]) return prev;
        const next = { ...prev };
        delete next[artId];
        return next;
      });
      try {
        const res = await bridge.readWorkArtifact(nodeId, {
          artifactId: artId,
          layer: "l3",
          maxBytes:
            kind === "media" ? MEDIA_ARTIFACT_PREVIEW_MAX_BYTES : 256 * 1024,
        });
        if (res.ok && res.data && res.data.cas) {
          setArtifactReadMap((prev) => ({ ...prev, [artId]: res.data! }));
        } else {
          setArtifactErrorMap((prev) => ({
            ...prev,
            [artId]: res.error ?? "未能读取该文档原始内容",
          }));
        }
      } catch (err) {
        setArtifactErrorMap((prev) => ({
          ...prev,
          [artId]: err instanceof Error ? err.message : "读取文档失败",
        }));
      } finally {
        setArtifactLoadingId((cur) => (cur === artId ? null : cur));
      }
    },
    [bridge, nodeId],
  );

  const handleToggleArtifact = useCallback(
    (artId: WorkArtifactId, kind: WorkArtifactKind) => {
      if (expandedArtId === artId) {
        setExpandedArtId(null);
        return;
      }
      setExpandedArtId(artId);
      if (!artifactReadMap[artId]) {
        void loadArtifactContent(artId, kind);
      }
    },
    [artifactReadMap, expandedArtId, loadArtifactContent],
  );

  const isConflict = card.kind === "conflict";
  const isStale = work.traits.stale === true;
  const isMetaWork = isEvolutionMetaWork(work);
  const terminal = isWorkTerminal(work.status);
  const liveExec = work.liveExecution ?? null;
  const liveState = liveExec?.state ?? "idle";
  const isLiveRunning =
    liveState === "running" ||
    liveState === "auditing" ||
    liveState === "queued" ||
    activeSession?.status === "running";
  const isDiscussing = liveState === "discussing";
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

  const deliverables = useMemo(
    () => buildDeliverablesFromSemanticDiff(card.l2.semanticDiffChunks),
    [card.l2.semanticDiffChunks],
  );

  const activeInheritTargets = useMemo(
    () => allWorks.filter((w) => w.id !== work.id && !isWorkTerminal(w.status)),
    [allWorks, work.id],
  );

  const fsrsMeta = useMemo(
    () =>
      work.cadence === "decaying" ? formatFsrsSummary(work.cadenceState) : "",
    [work.cadence, work.cadenceState],
  );
  const lifeMeta = useMemo(
    () =>
      work.cadence === "recurring"
        ? formatLifeRhythmSummary(work.cadenceState)
        : "",
    [work.cadence, work.cadenceState],
  );

  const acceptanceDoneMap = useMemo(() => {
    const raw = work.traits.acceptanceDone;
    return raw && typeof raw === "object"
      ? (raw as Readonly<Record<string, unknown>>)
      : {};
  }, [work.traits.acceptanceDone]);

  const heldStageLabel = useMemo(() => {
    const runsCount = activeDetail?.runs.length ?? card.l3.runIds.length;
    return runsCount > 0 ? "执行" : "就绪";
  }, [activeDetail?.runs.length, card.l3.runIds.length]);

  const currentStageIndex = resolveMainlineStageIndex(work.status);
  const primaryTakeoverSession =
    activeSession ?? boundSessions[0] ?? null;

  const handleToggleAcceptance = async (itemText: string) => {
    if (isBusy) return;
    const prevMap = acceptanceDoneMap;
    const nextMap = { ...prevMap, [itemText]: prevMap[itemText] !== true };
    const nextTraits = { ...work.traits, acceptanceDone: nextMap };
    setLocalBusy(true);
    try {
      if (onUpdateWork) {
        await onUpdateWork({ workId: work.id, traits: nextTraits });
      } else if (bridge.updateWork && nodeId) {
        await bridge.updateWork(nodeId, {
          workId: work.id,
          traits: nextTraits,
        });
      }
    } finally {
      setLocalBusy(false);
    }
  };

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

  const handleRedirectSubmit = async () => {
    const trimmed = redirectNote.trim();
    if (!trimmed || isBusy) return;
    await onQuickAction({
      workId: work.id,
      action: "redirect",
      note: trimmed,
    });
    setRedirectNote("");
    setRedirectOpen(false);
  };

  const handleArtifactSubmit = async () => {
    const title = artifactTitle.trim();
    if (!title || isBusy) return;
    const artifact: WorkActionArtifactInputDto = {
      kind: artifactKind,
      title,
      content: artifactContent.trim() || title,
      l1Summary: (artifactContent.trim() || title).slice(0, 140),
      stage: work.status,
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

  const handleApproveReview = () => {
    if (isBusy) return;
    const primaryCardAction = card.l1.actions.find((a) => a.primary);
    if (
      isConflict ||
      card.l1.intentionalFriction ||
      card.l1.risk === "high" ||
      card.l1.risk === "critical" ||
      !card.l1.reversible ||
      (primaryCardAction?.requiresChecklist?.length ?? 0) > 0
    ) {
      onRequestFriction(isConflict ? "resolve_conflict" : "approve", work, card, {
        ...(isConflict ? { resolution: "supersede_peer" as const } : {}),
      });
      return;
    }
    void onQuickAction({ workId: work.id, action: "approve" });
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

  const l2Prose =
    work.livingSpec?.trim() ||
    card.l2.rationale?.trim() ||
    work.summary?.trim() ||
    "";

  const hasConflictPendingCard = pendingItems.some(
    (p) => p.kind === "work_conflict",
  );

  const openSessionTarget = () => {
    const sid = liveExec?.sessionId || primaryTakeoverSession?.id;
    if (sid && onSelectSession) {
      onSelectSession(sid, primaryTakeoverSession?.hostId || nodeId);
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

  return (
    <aside
      className={`work-stage-drawer status-${work.status}${
        isConflict ? " tone-conflict" : ""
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
            {onClose && (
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
        </div>

        <div className="work-stage-tags">
          <span className="work-micro-tag tone-muted mono">
            {work.projectKey || "未绑定目录"}
          </span>
          <span className={`work-micro-tag status-${work.status}`}>
            {isConflict ? card.l1.badge : WORK_STATUS_LABEL[work.status]}
          </span>
          <span className={`work-micro-tag autonomy-${work.autonomy}`}>
            {WORK_AUTONOMY_LABEL[work.autonomy]}
          </span>
          {work.cadence !== "once" && (
            <span className={`work-micro-tag cadence-${work.cadence}`}>
              {WORK_CADENCE_LABEL[work.cadence]}
            </span>
          )}
          {isMetaWork && (
            <span className="work-micro-tag lens-evolution">流程改进</span>
          )}
          {(card.l1.risk === "high" ||
            card.l1.risk === "critical" ||
            !card.l1.reversible) && (
            <span className="work-micro-tag tone-danger">
              {WORK_RISK_LABEL[card.l1.risk]}
              {!card.l1.reversible ? " · 不可逆" : ""}
            </span>
          )}
          {isStale && (
            <span className="work-micro-tag tone-degraded">依据待核对</span>
          )}
          {activeLeases[0] && (
            <span
              className="work-micro-tag tone-muted mono"
              title={activeLeases[0].checkoutPath}
            >
              {WORK_ISOLATION_LABEL[activeLeases[0].isolationKind]}
            </span>
          )}
        </div>
      </header>

      {/* 2. Exact 5-Step Mainline Stepper */}
      <nav
        className="work-stage-stepper"
        aria-label="事项主线阶段"
        data-testid="work-stage-stepper"
      >
        {WORK_MAINLINE_STAGES.map((stage, idx) => {
          const isCurrent =
            work.status === stage ||
            (work.status === "blocked" &&
              ((heldStageLabel === "就绪" && stage === "ready") ||
                (heldStageLabel === "执行" && stage === "active")));
          const isPassed =
            currentStageIndex > idx && work.status !== "blocked";
          const isSelected = inspectedStage === stage;
          const count = stageArtifactCounts[stage];

          return (
            <div key={stage} className="work-stage-step-wrap">
              {idx > 0 && (
                <span className="work-stage-step-sep" aria-hidden="true">
                  ›
                </span>
              )}
              <button
                type="button"
                className={`work-stage-pill${isCurrent ? " is-current" : ""}${
                  isPassed ? " is-passed" : ""
                }${isSelected ? " is-inspected" : ""}${
                  work.status === "blocked" && isCurrent ? " is-held" : ""
                }`}
                aria-pressed={isSelected}
                onClick={() =>
                  setInspectedStage((cur) => (cur === stage ? "all" : stage))
                }
                data-testid={`work-stage-pill-${stage}`}
                title={`查看「${WORK_STAGE_SHORT_LABEL[stage]}」阶段文档 (${count})`}
              >
                <span className="work-stage-pill-dot" aria-hidden="true" />
                <span>{WORK_STAGE_SHORT_LABEL[stage]}</span>
                {count > 0 && (
                  <span className="work-stage-pill-count tnum">{count}</span>
                )}
              </button>
            </div>
          );
        })}
      </nav>

      {/* 3. Single Scrollable Body */}
      <div
        ref={bodyRef}
        className="work-stage-body"
        data-selectable="true"
        data-select-scope="work-detail"
        onMouseUp={handleBodyMouseUp}
      >
        {/* Off-Rail Banner: Blocked */}
        {work.status === "blocked" && (
          <section
            className="work-stage-banner tone-blocked"
            data-testid="work-stage-blocked-banner"
          >
            <div className="work-stage-banner-head">
              <AlertTriangle size={13} aria-hidden="true" />
              <span>⊗ {heldStageLabel}受阻</span>
            </div>
            {incomingBlockers.length > 0 ? (
              <div className="work-stage-blockers-list">
                {incomingBlockers.map((edge) => {
                  const upstream = worksById.get(edge.fromId);
                  const sourceLabel = formatWorkEdgeSourceLabel(edge.source);
                  return (
                    <div
                      key={`${edge.fromId}->${edge.toId}`}
                      className="work-stage-blocker-row"
                    >
                      <div className="work-stage-blocker-info">
                        <div className="work-stage-blocker-top">
                          <button
                            type="button"
                            className="work-link-btn"
                            onClick={() => onSelectWork?.(edge.fromId)}
                            title={upstream?.title ?? edge.fromId}
                          >
                            {upstream?.title ?? "前置事项"}
                          </button>
                          {sourceLabel && (
                            <span className="work-micro-tag tone-muted">
                              {sourceLabel}
                            </span>
                          )}
                        </div>
                        {edge.reason && (
                          <div className="work-stage-blocker-reason">
                            {edge.reason}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        className="work-btn work-btn-xs work-btn-secondary"
                        disabled={isBusy}
                        onClick={() =>
                          void onQuickAction({
                            workId: work.id,
                            action: "override_block",
                            blockerWorkId: edge.fromId,
                          })
                        }
                        data-testid={`work-override-block-${edge.fromId}`}
                      >
                        忽略误阻塞
                      </button>
                    </div>
                  );
                })}
              </div>
            ) : (
              <div className="work-stage-banner-row">
                <span className="work-stage-banner-text">
                  {card.l1.deltaLine || "当前被外部前置条件阻塞"}
                </span>
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-secondary"
                  disabled={isBusy}
                  onClick={() =>
                    void onQuickAction({
                      workId: work.id,
                      action: "override_block",
                    })
                  }
                  data-testid="work-override-block-generic"
                >
                  忽略误阻塞
                </button>
              </div>
            )}
          </section>
        )}

        {/* Off-Rail Banner: Composted / Superseded */}
        {(work.status === "composted" || work.status === "superseded") && (
          <section
            className="work-stage-banner tone-terminal"
            data-testid="work-stage-terminal-banner"
          >
            <div className="work-stage-banner-row">
              <span className="work-stage-banner-text">
                {work.status === "superseded"
                  ? "该事项已被新方案替代"
                  : "该事项已放弃并归档，保留经验可供复用"}
              </span>
              <div className="work-stage-banner-actions">
                {replacementWorkId && onSelectWork && (
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-secondary"
                    onClick={() => onSelectWork(replacementWorkId)}
                  >
                    查看替代项 →
                  </button>
                )}
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-accent"
                  disabled={isBusy}
                  onClick={() => setInheritOpen((v) => !v)}
                  data-testid={`work-inherit-trigger-${work.id}`}
                >
                  <Sprout size={11} aria-hidden="true" />
                  <span>复用经验</span>
                </button>
              </div>
            </div>
            {inheritOpen && (
              <div className="work-inline-panel">
                <select
                  className="work-select-input"
                  aria-label="选择复用历史经验的目标事项"
                  value={inheritTargetId}
                  onChange={(e) => setInheritTargetId(e.target.value)}
                >
                  <option value="__new__">基于本项经验创建新事项…</option>
                  {activeInheritTargets.map((t) => (
                    <option key={t.id} value={t.id}>
                      注入到：{t.title}
                    </option>
                  ))}
                </select>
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
          </section>
        )}

        {/* Cycle Banner: Recurring / Decaying in Done */}
        {work.status === "done" && work.cadence !== "once" && (
          <section
            className="work-stage-banner tone-cycle"
            data-testid="work-stage-cycle-banner"
          >
            <div className="work-stage-banner-row">
              <span className="work-stage-banner-text">
                ↻ 到期自动回「就绪」
                {fsrsMeta ? ` · ${fsrsMeta}` : lifeMeta ? ` · ${lifeMeta}` : ""}
              </span>
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-secondary"
                disabled={isBusy}
                onClick={() =>
                  void onQuickAction({ workId: work.id, action: "reawaken" })
                }
                data-testid={`work-reawaken-${work.id}`}
              >
                <RotateCcw size={11} aria-hidden="true" />
                <span>立即唤醒</span>
              </button>
            </div>
          </section>
        )}

        {/* Contextual Live Strip */}
        {(isLiveRunning || activeSession) && (
          <LiveSessionMiniStrip
            session={activeSession}
            liveSummary={liveExec?.summary}
            liveStateLabel={WORK_LIVE_EXECUTION_LABEL[liveState]}
            onOpenSession={openSessionTarget}
          />
        )}

        {/* Discussing Strip */}
        {isDiscussing && work.status === "shaping" && (
          <div className="work-stage-discussing-strip">
            <span className="work-stage-discussing-label">
              立项 · 讨论中
              {liveExec?.summary ? ` · ${liveExec.summary}` : ""}
            </span>
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-primary"
              disabled={isBusy}
              onClick={() =>
                void onQuickAction({
                  workId: work.id,
                  action: "transition",
                  toStatus: "ready",
                })
              }
            >
              方案已定 → 就绪
            </button>
          </div>
        )}

        {/* Contextual Inline Pending Interactions (reuses PendingEnvelopeCard!) */}
        {pendingItems.length > 0 && (
          <div
            className="work-stage-pending-slot"
            data-decision-queue="true"
            data-testid="work-stage-pending-slot"
          >
            {pendingItems.map((item) => (
              <PendingEnvelopeCard
                key={item.id}
                item={item}
                busy={isBusy}
                onOpenWork={onSelectWork}
                onOpenSession={(sid) => onSelectSession?.(sid, nodeId)}
                onOpenSubagent={(sid) =>
                  (onOpenSubagent ?? onSelectSession)?.(sid, nodeId)
                }
                onResolveWorkAction={onResolveWorkPending}
                onResolveApproval={onResolveApproval}
                onAnswerQuestion={onAnswerQuestion}
                onRespondElicitation={onRespondElicitation}
                onOpenExternalUrl={
                  bridge.openExternalUrl
                    ? async (url) => {
                        await bridge.openExternalUrl!(url);
                      }
                    : undefined
                }
                onDefer={onDeferPending}
                onOpenFile={onOpenFile}
              />
            ))}
          </div>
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

        {/* Contextual Intake Triage Slot (wired to bridge.triageWork) */}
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

        {/* Standalone Conflict Resolution Strip (when not already shown via PendingEnvelopeCard) */}
        {isConflict && !hasConflictPendingCard && (
          <section
            className="work-conflict-strip"
            data-testid={`work-conflict-strip-${work.id}`}
          >
            <div className="work-conflict-strip-label">
              <GitMerge size={12} aria-hidden="true" />
              <span>方案分歧裁决（需二次确认）</span>
            </div>
            <div className="work-conflict-strip-actions">
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-secondary"
                disabled={isBusy}
                onClick={() =>
                  onRequestFriction("resolve_conflict", work, card, {
                    resolution: "compost_self",
                  })
                }
              >
                留旧（放弃当前）
              </button>
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-danger-soft"
                disabled={isBusy}
                onClick={() =>
                  onRequestFriction("resolve_conflict", work, card, {
                    resolution: "supersede_peer",
                  })
                }
              >
                留新（替代对端）
              </button>
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-secondary"
                disabled={isBusy}
                onClick={() =>
                  onRequestFriction("resolve_conflict", work, card, {
                    resolution: "keep_both",
                  })
                }
              >
                折中保留
              </button>
            </div>
          </section>
        )}

        {/* Inline Memory Rating for Decaying Works */}
        {work.cadence === "decaying" &&
          work.status !== "composted" &&
          work.status !== "superseded" && (
            <div
              className="work-fsrs-strip"
              data-testid={`work-fsrs-strip-${work.id}`}
            >
              <div className="work-fsrs-label">
                <Sparkles size={12} aria-hidden="true" />
                <span>间隔复习评分</span>
                {fsrsMeta && <span className="mono tnum">({fsrsMeta})</span>}
              </div>
              <div className="work-fsrs-buttons">
                {FSRS_BUTTONS.map((btn) => (
                  <button
                    key={btn.rating}
                    type="button"
                    disabled={isBusy}
                    className={`work-fsrs-btn tone-${btn.tone}`}
                    onClick={() =>
                      void onQuickAction({
                        workId: work.id,
                        action: "review_rating",
                        rating: btn.rating,
                      })
                    }
                    data-testid={`work-fsrs-${btn.rating}-${work.id}`}
                  >
                    {btn.label}
                  </button>
                ))}
              </div>
            </div>
          )}

        {/* Inline Recurring Habit Check-in */}
        {work.cadence === "recurring" &&
          onLifeCheckIn &&
          work.status !== "composted" &&
          work.status !== "superseded" && (
            <div className="work-stage-life-strip">
              <span className="work-muted-hint">
                {lifeMeta || "周期节律打卡"}
              </span>
              <div className="work-stage-life-btns">
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-primary"
                  disabled={isBusy}
                  onClick={() => void onLifeCheckIn(work.id, "completed")}
                  data-testid={`work-life-complete-${work.id}`}
                >
                  <CheckCircle2 size={11} aria-hidden="true" />
                  <span>打卡完成</span>
                </button>
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-secondary"
                  disabled={isBusy}
                  onClick={() => void onLifeCheckIn(work.id, "skipped")}
                  data-testid={`work-life-skip-${work.id}`}
                >
                  <SkipForward size={11} aria-hidden="true" />
                  <span>温和跳过</span>
                </button>
              </div>
            </div>
          )}

        {/* 4. Stage-Anchored Recorded Artifacts */}
        <section
          className="work-stage-section"
          data-testid="work-stage-artifacts"
        >
          <div className="work-stage-section-bar">
            <div className="work-stage-section-head">
              <FileText size={12} aria-hidden="true" />
              <span>
                {inspectedStage === "all"
                  ? `全部阶段文档 (${stageArtifacts.length})`
                  : `${WORK_STAGE_SHORT_LABEL[inspectedStage]}阶段文档 (${visibleArtifacts.length})`}
              </span>
            </div>
            <div className="work-stage-section-right">
              {inspectedStage !== "all" && stageArtifacts.length > visibleArtifacts.length && (
                <button
                  type="button"
                  className="work-link-btn"
                  onClick={() => setInspectedStage("all")}
                  data-testid="work-stage-artifacts-show-all"
                >
                  查看全部 ({stageArtifacts.length})
                </button>
              )}
              {codeWorkspaceEnabled && effectiveCwd && onOpenWorkInspector && (
                <button
                  type="button"
                  className="work-link-btn"
                  onClick={openInspectorTarget}
                  data-testid="work-stage-open-inspector"
                >
                  {supportsDiff ? (
                    <FileDiff size={11} aria-hidden="true" />
                  ) : (
                    <FileText size={11} aria-hidden="true" />
                  )}
                  <span>{supportsDiff ? "查看文件与 Diff" : "查看文件"}</span>
                </button>
              )}
            </div>
          </div>

          {visibleArtifacts.length === 0 ? (
            <div className="work-muted-hint">
              {inspectedStage === "all"
                ? "当前尚无记录产出文档"
                : `「${WORK_STAGE_SHORT_LABEL[inspectedStage]}」阶段暂无记录文档`}
            </div>
          ) : (
            <div className="work-stage-artifact-list">
              {visibleArtifacts.map((art) => {
                const isOpen = expandedArtId === art.id;
                const readData = artifactReadMap[art.id];
                const errText = artifactErrorMap[art.id];
                const isLoadingArt = artifactLoadingId === art.id;
                const cas = readData?.cas;
                const isBinaryOrMedia =
                  art.kind === "media" || cas?.encoding === "base64";
                const safeImgUrl =
                  isBinaryOrMedia &&
                  cas &&
                  !cas.truncated &&
                  cas.encoding === "base64" &&
                  cas.content
                    ? buildSafeImageDataUrl(
                        cas.content,
                        cas.mimeType ?? art.mimeType ?? "image/png",
                      )
                    : null;

                return (
                  <div
                    key={art.id}
                    className={`work-stage-artifact-item${
                      isOpen ? " is-open" : ""
                    }`}
                    data-testid={`work-stage-artifact-${art.id}`}
                  >
                    <button
                      type="button"
                      className="work-stage-artifact-head"
                      aria-expanded={isOpen}
                      onClick={() => handleToggleArtifact(art.id, art.kind)}
                    >
                      {isOpen ? (
                        <ChevronDown size={12} aria-hidden="true" />
                      ) : (
                        <ChevronRight size={12} aria-hidden="true" />
                      )}
                      <span className="work-micro-tag tone-muted">
                        {WORK_ARTIFACT_KIND_LABEL[art.kind]}
                      </span>
                      {inspectedStage === "all" && (
                        <span className="work-micro-tag tone-muted">
                          {WORK_STAGE_SHORT_LABEL[art.stage]}
                        </span>
                      )}
                      <span className="work-stage-artifact-title">
                        {art.title}
                      </span>
                      {art.originRoleId && (
                        <span
                          className="work-micro-tag tone-muted"
                          title={art.originRoleId}
                        >
                          {formatWorkRoleLabel(art.originRoleId)}
                        </span>
                      )}
                      {art.createdAt && (
                        <span className="work-stage-artifact-time mono tnum">
                          {formatRelativeIso(art.createdAt)}
                        </span>
                      )}
                    </button>

                    {isOpen && (
                      <div className="work-stage-artifact-preview">
                        {isLoadingArt ? (
                          <div className="work-muted-hint">正在读取文档…</div>
                        ) : errText ? (
                          <div className="work-inline-error">
                            <span>{errText}</span>
                            <button
                              type="button"
                              className="work-btn work-btn-xs work-btn-secondary"
                              onClick={() =>
                                void loadArtifactContent(art.id, art.kind)
                              }
                            >
                              重试
                            </button>
                          </div>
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
                            onOpenFile={onOpenFile}
                          />
                        ) : art.l1Summary ? (
                          <p className="work-stage-artifact-fallback">
                            {art.l1Summary}
                          </p>
                        ) : (
                          <div className="work-muted-hint">暂无可预览内容</div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {deliverables.length > 0 && (
            <div className="work-deliverables-wrap">
              <DeliverablesCard
                deliverables={deliverables}
                density="compact"
                onOpenDiffFile={
                  effectiveCwd && onOpenWorkInspector
                    ? () => openInspectorTarget()
                    : onOpenFile
                      ? (path) => onOpenFile({ rawPath: path })
                      : undefined
                }
              />
            </div>
          )}
        </section>

        {/* 5. Honest Tri-State Acceptance Checklist ([x] / [ ] / [~]) */}
        {acceptanceList.length > 0 && (
          <section
            className="work-stage-section"
            data-testid="work-stage-acceptance"
          >
            <div className="work-stage-section-head">
              <span>
                验收标准 (
                {
                  acceptanceList.filter(
                    (item) => acceptanceDoneMap[item] === true,
                  ).length
                }
                /{acceptanceList.length})
              </span>
            </div>
            <ul className="work-stage-checklist">
              {acceptanceList.map((item) => {
                const done = acceptanceDoneMap[item] === true;
                const blockedState = !done && work.status === "blocked";
                const glyph = done ? "[x]" : blockedState ? "[~]" : "[ ]";
                return (
                  <li
                    key={item}
                    className={`work-stage-check-row${
                      done ? " is-done" : blockedState ? " is-blocked" : ""
                    }`}
                  >
                    <button
                      type="button"
                      className="work-stage-check-btn"
                      disabled={isBusy}
                      aria-pressed={done}
                      onClick={() => void handleToggleAcceptance(item)}
                      data-check-state={
                        done ? "done" : blockedState ? "blocked" : "pending"
                      }
                    >
                      <span className="work-stage-check-glyph mono">
                        {glyph}
                      </span>
                      <span className="work-stage-check-text">{item}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {/* 6. Living Spec / Rationale + Test Proofs + Seamful Blindspots */}
        {l2Prose && (
          <section className="work-stage-section">
            <div className="work-stage-section-head">
              <span>方案说明（划词可就地追问）</span>
            </div>
            <div className="work-l2-prose">
              <MarkdownBody content={l2Prose} compact onOpenFile={onOpenFile} />
            </div>
          </section>
        )}

        {card.l2.testProofs.length > 0 && (
          <section className="work-stage-section">
            <div className="work-stage-section-head">
              <span>验证回执</span>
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

        {/* Inline Redirect Box (for review "打回修改") */}
        {redirectOpen && (
          <div
            className="work-inline-panel"
            data-testid="work-stage-redirect-form"
          >
            <input
              type="text"
              className="work-text-input"
              placeholder="输入修改反馈，回车退回重新执行…"
              value={redirectNote}
              onChange={(e) => setRedirectNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleRedirectSubmit();
                }
              }}
              data-testid="work-stage-redirect-input"
            />
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-primary"
              disabled={isBusy || !redirectNote.trim()}
              onClick={() => void handleRedirectSubmit()}
              data-testid="work-stage-redirect-submit"
            >
              退回修改
            </button>
          </div>
        )}

        {/* Inline Add Artifact Form (triggered from ··· menu) */}
        {artifactFormOpen && (
          <div className="work-inline-panel stacked">
            <div className="work-inline-row">
              <select
                className="work-select-mini"
                aria-label="文档类型"
                value={artifactKind}
                onChange={(e) =>
                  setArtifactKind(e.target.value as WorkArtifactKind)
                }
              >
                {ADD_ARTIFACT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {WORK_ARTIFACT_KIND_LABEL[k]}
                  </option>
                ))}
              </select>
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
                保存文档
              </button>
            </div>
          </div>
        )}

        {/* Inline Mount Directory Form (triggered from ··· menu) */}
        {mountFormOpen && (
          <div className="work-inline-panel stacked">
            <div className="work-inline-row">
              <select
                className="work-select-mini"
                aria-label="工作区类型"
                value={mountDriver}
                onChange={(e) =>
                  setMountDriver(e.target.value as WorkWorkspaceDriverKind)
                }
              >
                <option value="git">Git 仓库</option>
                <option value="folder">普通目录</option>
              </select>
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

      {/* 7. Single Clean Action Footer (max 2 primary buttons + ··· overflow) */}
      <footer className="work-stage-footer" data-testid="work-stage-footer">
        <div className="work-stage-footer-primary">
          {isConflict ? (
            <button
              type="button"
              className="work-btn work-btn-sm work-btn-danger-soft"
              disabled={isBusy}
              onClick={handleApproveReview}
              data-testid={`work-card-primary-${work.id}`}
            >
              解决分歧
            </button>
          ) : work.status === "shaping" ? (
            <>
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-secondary"
                disabled={isBusy}
                onClick={() =>
                  void onQuickAction({
                    workId: work.id,
                    action: "transition",
                    toStatus: "ready",
                  })
                }
                data-testid="work-stage-action-ready"
              >
                整理就绪
              </button>
              {onDispatchWork && (
                <button
                  type="button"
                  className="work-btn work-btn-sm work-btn-primary"
                  disabled={isBusy}
                  onClick={() => void onDispatchWork(work, effectiveCwd)}
                  data-testid={`work-card-primary-${work.id}`}
                >
                  <Play size={11} aria-hidden="true" />
                  <span>直接派发</span>
                </button>
              )}
            </>
          ) : work.status === "ready" ? (
            <button
              type="button"
              className="work-btn work-btn-sm work-btn-primary"
              disabled={isBusy || !onDispatchWork}
              onClick={() => {
                if (onDispatchWork) void onDispatchWork(work, effectiveCwd);
              }}
              title={
                onDispatchWork
                  ? "派发后台执行会话"
                  : "当前节点不支持直接派发"
              }
              data-testid={`work-card-primary-${work.id}`}
            >
              <Play size={11} aria-hidden="true" />
              <span>派发执行</span>
            </button>
          ) : work.status === "active" && isLiveRunning ? (
            <>
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-primary"
                onClick={openSessionTarget}
                data-testid={`work-card-primary-${work.id}`}
              >
                <ArrowUpRight size={12} aria-hidden="true" />
                <span>查看过程</span>
              </button>
              {codeWorkspaceEnabled && effectiveCwd && onOpenWorkInspector && (
                <button
                  type="button"
                  className="work-btn work-btn-sm work-btn-secondary"
                  onClick={openInspectorTarget}
                  data-testid="work-stage-action-diff"
                >
                  {supportsDiff ? (
                    <FileDiff size={12} aria-hidden="true" />
                  ) : (
                    <FileText size={12} aria-hidden="true" />
                  )}
                  <span>{supportsDiff ? "查看 Diff" : "查看文件"}</span>
                </button>
              )}
            </>
          ) : work.status === "active" ? (
            <>
              {onDispatchWork && (
                <button
                  type="button"
                  className="work-btn work-btn-sm work-btn-primary"
                  disabled={isBusy}
                  onClick={() => void onDispatchWork(work, effectiveCwd)}
                  data-testid={`work-card-primary-${work.id}`}
                >
                  {liveState === "failed" || liveState === "stalled" ? (
                    <RefreshCw size={11} aria-hidden="true" />
                  ) : (
                    <Play size={11} aria-hidden="true" />
                  )}
                  <span>
                    {liveState === "failed" || liveState === "stalled"
                      ? "重试"
                      : "继续执行"}
                  </span>
                </button>
              )}
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-secondary"
                disabled={isBusy}
                onClick={() =>
                  void onQuickAction({
                    workId: work.id,
                    action: "transition",
                    toStatus: "review",
                  })
                }
                data-testid="work-stage-action-submit-review"
              >
                提交待验
              </button>
            </>
          ) : work.status === "review" ? (
            <>
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-secondary"
                disabled={isBusy}
                onClick={() => setRedirectOpen((v) => !v)}
                data-testid="work-stage-action-reject"
              >
                打回修改
              </button>
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-primary"
                disabled={isBusy}
                onClick={handleApproveReview}
                data-testid={`work-card-primary-${work.id}`}
              >
                <Check size={12} aria-hidden="true" />
                <span>批准完成</span>
              </button>
            </>
          ) : work.status === "blocked" ? (
            <>
              {onOpenHome && (
                <button
                  type="button"
                  className="work-btn work-btn-sm work-btn-secondary"
                  onClick={() => onOpenHome(work.id)}
                >
                  展开主页
                </button>
              )}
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
                忽略阻塞
              </button>
            </>
          ) : work.status === "done" && work.cadence !== "once" ? (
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
                <span>添加文档 / 教训</span>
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
      </footer>
    </aside>
  );
}
