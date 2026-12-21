import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Archive,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  FilePlus2,
  FolderGit2,
  FolderMinus,
  GitMerge,
  HelpCircle,
  Layers,
  MessageSquareText,
  Play,
  RefreshCw,
  RotateCcw,
  SkipForward,
  Sparkles,
  Sprout,
} from "lucide-react";
import type { ParsedFileReference } from "../bridge/path-utils";
import type {
  WorkActionArtifactInputDto,
  WorkActionRequest,
  WorkArtifactId,
  WorkArtifactKind,
  WorkAskQuoteContextDto,
  WorkConflictResolution,
  WorkDecayingReviewRating,
  WorkGlassBoxCardDto,
  WorkId,
  WorkLifeCheckInOutcome,
  WorkRecordDto,
  WorkStatus,
  WorkWorkspaceDriverKind,
  WorkspaceEntry,
} from "../bridge/types";
import { DeliverablesCard } from "./DeliverablesCard";
import { MarkdownBody } from "./MarkdownBody";
import { SelectionPopover } from "./SelectionPopover";
import { MAX_SNIPPET_CHARS, getSelectionRect } from "./selection-utils";
import {
  WORK_ARTIFACT_KIND_LABEL,
  WORK_CADENCE_LABEL,
  WORK_RISK_LABEL,
  WORK_STATUS_LABEL,
  buildDeliverablesFromSemanticDiff,
  formatFsrsSummary,
  formatLifeRhythmSummary,
  formatRelativeIso,
  isEvolutionMetaWork,
  isWorkTerminal,
} from "./work-view-utils";

interface WorkGlassCardProps {
  work: WorkRecordDto;
  card: WorkGlassBoxCardDto;
  allWorks: readonly WorkRecordDto[];
  hostWorkspaces: readonly WorkspaceEntry[];
  busy?: boolean;
  defaultExpanded?: boolean;
  focusExpandSeq?: number;
  showLifeActions?: boolean;
  onQuickAction: (req: WorkActionRequest) => Promise<void>;
  onLifeCheckIn?: (
    workId: WorkId,
    outcome: WorkLifeCheckInOutcome,
  ) => Promise<void>;
  onRequestFriction: (
    action: "approve" | "compost" | "supersede" | "resolve_conflict",
    work: WorkRecordDto,
    card: WorkGlassBoxCardDto,
    opts?: { resolution?: WorkConflictResolution },
  ) => void;
  onMountWorkspace: (
    workId: WorkId,
    op: "mount" | "unmount",
    opts?: { driver?: WorkWorkspaceDriverKind; rootPath?: string },
  ) => Promise<void>;
  onInheritHeritage: (sourceWorkId: WorkId, targetWorkId: WorkId | "__new__") => Promise<void>;
  onOpenL3: (workId: WorkId, artifactId?: WorkArtifactId) => void;
  onOpenAsk: (work: WorkRecordDto, quote?: WorkAskQuoteContextDto) => void;
  onOpenFile?: (target: ParsedFileReference) => void;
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

const ARTIFACT_KINDS: readonly WorkArtifactKind[] = [
  "lesson",
  "decision",
  "note",
  "spec",
  "proof",
];

export function WorkGlassCard({
  work,
  card,
  allWorks,
  hostWorkspaces,
  busy = false,
  defaultExpanded = false,
  focusExpandSeq,
  showLifeActions = false,
  onQuickAction,
  onLifeCheckIn,
  onRequestFriction,
  onMountWorkspace,
  onInheritHeritage,
  onOpenL3,
  onOpenAsk,
  onOpenFile,
}: WorkGlassCardProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [redirectOpen, setRedirectOpen] = useState(false);
  const [redirectNote, setRedirectNote] = useState("");
  const [artifactFormOpen, setArtifactFormOpen] = useState(false);
  const [artifactKind, setArtifactKind] = useState<WorkArtifactKind>("lesson");
  const [artifactTitle, setArtifactTitle] = useState("");
  const [artifactContent, setArtifactContent] = useState("");
  const [mountFormOpen, setMountFormOpen] = useState(false);
  const [mountDriver, setMountDriver] = useState<WorkWorkspaceDriverKind>("git");
  const [mountPath, setMountPath] = useState(hostWorkspaces[0]?.cwd ?? "");
  const [inheritOpen, setInheritOpen] = useState(false);
  const [inheritTargetId, setInheritTargetId] = useState<string>("__new__");
  const [selectionPop, setSelectionPop] = useState<{
    rect: DOMRect;
    text: string;
  } | null>(null);
  const cardRef = useRef<HTMLElement | null>(null);
  const l2Ref = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (focusExpandSeq === undefined) return;
    setExpanded(true);
    cardRef.current?.scrollIntoView?.({
      behavior: "smooth",
      block: "nearest",
    });
  }, [focusExpandSeq]);

  const isConflict = card.kind === "conflict";
  const isReview = card.kind === "review" || work.status === "review";
  const isStale = work.traits.stale === true;
  const isMetaWork = isEvolutionMetaWork(work);
  const terminal = isWorkTerminal(work.status);
  const canLifeCheckIn = Boolean(
    showLifeActions &&
      onLifeCheckIn &&
      work.cadence === "recurring" &&
      work.status !== "composted" &&
      work.status !== "superseded",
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
  const deliverables = useMemo(
    () => buildDeliverablesFromSemanticDiff(card.l2.semanticDiffChunks),
    [card.l2.semanticDiffChunks],
  );
  const activeInheritTargets = useMemo(
    () => allWorks.filter((w) => w.id !== work.id && !isWorkTerminal(w.status)),
    [allWorks, work.id],
  );
  const primaryCardAction = useMemo(
    () => card.l1.actions.find((a) => a.primary),
    [card.l1.actions],
  );

  const dismissSelection = useCallback(() => {
    setSelectionPop(null);
  }, []);

  const handleL2MouseUp = useCallback(() => {
    if (typeof window === "undefined") return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      setSelectionPop(null);
      return;
    }
    const container = l2Ref.current;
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
    });
  }, []);

  const handlePrimaryClick = () => {
    if (busy) return;
    if (isConflict) {
      onRequestFriction("resolve_conflict", work, card, {
        resolution: "supersede_peer",
      });
      return;
    }
    if (card.l1.intentionalFriction || primaryCardAction?.requiresChecklist?.length) {
      onRequestFriction("approve", work, card);
      return;
    }
    if (work.status === "review" || work.status === "blocked") {
      void onQuickAction({ workId: work.id, action: "approve" });
      return;
    }
    if (work.status === "shaping") {
      void onQuickAction({
        workId: work.id,
        action: "transition",
        toStatus: "ready",
      });
      return;
    }
    if (work.status === "ready") {
      void onQuickAction({
        workId: work.id,
        action: "transition",
        toStatus: "active",
      });
      return;
    }
    if (work.status === "active") {
      void onQuickAction({
        workId: work.id,
        action: "transition",
        toStatus: "done",
      });
      return;
    }
    void onQuickAction({ workId: work.id, action: "reopen", toStatus: "ready" });
  };

  const primaryLabel = isConflict
    ? primaryCardAction?.label ?? "批准新方案"
    : work.status === "review"
      ? "批准完成"
      : work.status === "shaping"
        ? "标记就绪"
        : work.status === "ready"
          ? "开始推进"
          : work.status === "active"
            ? "标记完成"
            : "重新打开";

  const handleRedirectSubmit = async () => {
    const trimmed = redirectNote.trim();
    if (!trimmed || busy) return;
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
    if (!title || busy) return;
    const artifact: WorkActionArtifactInputDto = {
      kind: artifactKind,
      title,
      content: artifactContent.trim() || title,
      l1Summary: (artifactContent.trim() || title).slice(0, 140),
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
    if (!trimmed || busy) return;
    await onMountWorkspace(work.id, "mount", {
      driver: mountDriver,
      rootPath: trimmed,
    });
    setMountFormOpen(false);
  };

  const handleInheritSubmit = async () => {
    if (busy) return;
    await onInheritHeritage(
      work.id,
      inheritTargetId === "__new__" ? "__new__" : (inheritTargetId as WorkId),
    );
    setInheritOpen(false);
  };

  const cardToneClass = isConflict
    ? "rail-danger"
    : isReview
      ? "rail-approval"
      : isStale
        ? "rail-degraded"
        : "";

  const l2Prose =
    card.l2.rationale?.trim() ||
    work.livingSpec?.trim() ||
    work.summary?.trim() ||
    "暂无 L2 活体规格说明。";

  return (
    <article
      ref={cardRef}
      className={`work-glass-card ${cardToneClass} ${expanded ? "expanded" : ""}`.trim()}
      data-testid="work-glass-card"
      data-work-id={work.id}
      data-attention={card.attentionLevel}
    >
      {/* L1 Glance Row (<2s scan, click header to expand L2 in 0ms) */}
      <div className="work-card-l1">
        <button
          type="button"
          className="work-card-l1-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          data-testid={`work-card-toggle-${work.id}`}
        >
          <span className="work-card-chevron" aria-hidden="true">
            {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
          </span>
          <div className="work-card-l1-content">
            <div className="work-card-l1-top">
              <span className={`work-status-dot status-${work.status}`} />
              <span className="work-card-l1-title">{work.title}</span>
              <div className="work-card-tags">
                <span className={`work-micro-tag status-${work.status}`}>
                  {isConflict ? card.l1.badge : WORK_STATUS_LABEL[work.status]}
                </span>
                {work.cadence !== "once" && (
                  <span className={`work-micro-tag cadence-${work.cadence}`}>
                    {WORK_CADENCE_LABEL[work.cadence]}
                  </span>
                )}
                {isMetaWork && (
                  <span className="work-micro-tag lens-evolution">自演化</span>
                )}
                {(card.l1.risk === "high" || card.l1.risk === "critical" || !card.l1.reversible) && (
                  <span className="work-micro-tag tone-danger">
                    {WORK_RISK_LABEL[card.l1.risk]}
                    {!card.l1.reversible ? " · 不可逆" : ""}
                  </span>
                )}
                {isStale && (
                  <span className="work-micro-tag tone-degraded">锚点陈旧</span>
                )}
                <span className="work-micro-tag tone-muted mono">
                  {work.projectKey ? work.projectKey : "无工作区"}
                </span>
              </div>
            </div>

            <div className="work-card-l1-sub">
              <span className="work-card-delta">
                {card.l1.deltaLine || work.summary || "点击展开 L2 规格、决策依据与验证回执"}
              </span>
              <span className="work-card-meta-right mono tnum">
                {(isReview || isConflict) && (
                  <span>{Math.round(card.l1.confidence * 100)}% 置信</span>
                )}
                {fsrsMeta && <span>{fsrsMeta}</span>}
                {lifeMeta && <span>{lifeMeta}</span>}
                <span>
                  <Clock size={11} />
                  {formatRelativeIso(work.updatedAt)}
                </span>
              </span>
            </div>
          </div>
        </button>

        <div className="work-card-l1-actions">
          {canLifeCheckIn ? (
            <>
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-primary"
                disabled={busy}
                onClick={() => void onLifeCheckIn!(work.id, "completed")}
                data-testid={`work-life-complete-${work.id}`}
                title="记录本次节律完成并累计连胜"
              >
                <CheckCircle2 size={12} />
                <span>打卡完成</span>
              </button>
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-secondary"
                disabled={busy}
                onClick={() => void onLifeCheckIn!(work.id, "skipped")}
                data-testid={`work-life-skip-${work.id}`}
                title="温和跳过当前窗口，不产生逾期债，保留历史最佳连胜"
              >
                <SkipForward size={12} />
                <span>温和跳过</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              className={`work-btn work-btn-sm ${
                isConflict
                  ? "work-btn-danger-soft"
                  : isReview
                    ? "work-btn-primary"
                    : "work-btn-secondary"
              }`}
              disabled={busy}
              onClick={handlePrimaryClick}
              data-testid={`work-card-primary-${work.id}`}
            >
              {primaryLabel}
            </button>
          )}
          <button
            type="button"
            className="work-btn work-btn-sm work-btn-ghost"
            onClick={() => onOpenAsk(work)}
            title="就地只读追问（不改写文件与账本）"
            data-testid={`work-card-ask-${work.id}`}
          >
            <MessageSquareText size={12} />
            <span>追问</span>
          </button>
          <button
            type="button"
            className="work-btn work-btn-sm work-btn-ghost"
            onClick={() => onOpenL3(work.id)}
            title="穿透 L3 原始制品、事件日志与工作区 Diff"
            data-testid={`work-card-l3-${work.id}`}
          >
            <Layers size={12} />
            <span>穿透 L3</span>
          </button>
        </div>
      </div>

      {/* L2 Local 0ms Inline Expansion */}
      {expanded && (
        <div
          ref={l2Ref}
          className="work-card-l2"
          data-testid="work-card-l2"
          data-selectable="true"
          data-select-scope="work-detail"
          onMouseUp={handleL2MouseUp}
        >
          {/* Living Spec & Rationale */}
          <div className="work-l2-section">
            <div className="work-l2-section-label">L2 活体规格与决策依据（划词可就地追问）</div>
            <div className="work-l2-prose">
              <MarkdownBody content={l2Prose} compact onOpenFile={onOpenFile} />
            </div>
          </div>

          {/* Acceptance Criteria */}
          {work.acceptance.length > 0 && (
            <div className="work-l2-section">
              <div className="work-l2-section-label">验收标准</div>
              <ul className="work-l2-checklist">
                {work.acceptance.map((item) => (
                  <li key={item}>
                    <CheckCircle2 size={12} className="work-check-icon" />
                    <span>{item}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Rejected Options */}
          {card.l2.rejectedOptions.length > 0 && (
            <div className="work-l2-section">
              <div className="work-l2-section-label">已评估并拒绝的备选方案</div>
              <div className="work-rejected-list">
                {card.l2.rejectedOptions.map((opt) => (
                  <div key={opt.option} className="work-rejected-item">
                    <div className="work-rejected-title">{opt.option}</div>
                    <div className="work-rejected-reason">{opt.reasonRejected}</div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Semantic Diff Chunks (reuses DeliverablesCard when files exist) */}
          {card.l2.semanticDiffChunks.length > 0 && (
            <div className="work-l2-section">
              <div className="work-l2-section-label">语义变更摘要</div>
              <div className="work-semantic-chunks">
                {card.l2.semanticDiffChunks.map((chunk) => (
                  <div key={`${chunk.scope}-${chunk.summary}`} className="work-semantic-chunk">
                    <span className="work-micro-tag tone-muted mono">{chunk.changeKind}</span>
                    <span className="work-semantic-scope mono">{chunk.scope}</span>
                    <span className="work-semantic-summary">{chunk.summary}</span>
                  </div>
                ))}
              </div>
              {deliverables.length > 0 && (
                <div className="work-deliverables-wrap">
                  <DeliverablesCard
                    deliverables={deliverables}
                    density="compact"
                    onOpenDiffFile={
                      work.workspaceMountId
                        ? () => onOpenL3(work.id)
                        : onOpenFile
                          ? (path) => onOpenFile({ rawPath: path })
                          : undefined
                    }
                  />
                </div>
              )}
            </div>
          )}

          {/* Test Proofs */}
          {card.l2.testProofs.length > 0 && (
            <div className="work-l2-section">
              <div className="work-l2-section-label">验证回执</div>
              <div className="work-proofs-list">
                {card.l2.testProofs.map((proof) => (
                  <div key={proof.label} className="work-proof-row">
                    <span className={`work-proof-dot status-${proof.status}`} />
                    <span className="work-proof-label mono">{proof.label}</span>
                    <span className="work-proof-summary">{proof.summary}</span>
                    {proof.artifactId && (
                      <button
                        type="button"
                        className="work-link-btn"
                        onClick={() => onOpenL3(work.id, proof.artifactId)}
                      >
                        查看制品
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Seamful Blindspots (2px left semantic rail) */}
          {card.l2.seamfulBlindspots.length > 0 && (
            <div className="work-blindspot-callout">
              <div className="work-blindspot-head">
                <AlertTriangle size={12} />
                <span>显式盲区与待核验边界</span>
              </div>
              <ul>
                {card.l2.seamfulBlindspots.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            </div>
          )}

          {/* Attached Artifacts Quick Chips */}
          {card.l3.artifactRefs.length > 0 && (
            <div className="work-l2-section">
              <div className="work-l2-section-label">关联 CAS 制品 ({card.l3.artifactRefs.length})</div>
              <div className="work-artifact-chips">
                {card.l3.artifactRefs.map((ref) => (
                  <button
                    key={ref.artifactId}
                    type="button"
                    className="work-artifact-chip mono"
                    onClick={() => onOpenL3(work.id, ref.artifactId)}
                  >
                    <span>{WORK_ARTIFACT_KIND_LABEL[ref.kind]}</span>
                    <span className="work-chip-sep">·</span>
                    <span>{ref.artifactId}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Inline FSRS Memory Rating Strip for Decaying Works */}
          {work.cadence === "decaying" &&
            work.status !== "composted" &&
            work.status !== "superseded" && (
            <div className="work-fsrs-strip" data-testid={`work-fsrs-strip-${work.id}`}>
              <div className="work-fsrs-label">
                <Sparkles size={12} />
                <span>FSRS 记忆复习评分</span>
                {fsrsMeta && <span className="mono tnum">({fsrsMeta})</span>}
              </div>
              <div className="work-fsrs-buttons">
                {FSRS_BUTTONS.map((btn) => (
                  <button
                    key={btn.rating}
                    type="button"
                    disabled={busy}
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

          {/* Inline Conflict Resolution Strip (gated by WorkFrictionConfirm) */}
          {isConflict && (
            <div className="work-conflict-strip" data-testid={`work-conflict-strip-${work.id}`}>
              <div className="work-conflict-strip-label">
                <GitMerge size={12} />
                <span>矛盾裁决（受确认摩擦保护）</span>
              </div>
              <div className="work-conflict-strip-actions">
                <button
                  type="button"
                  className="work-btn work-btn-sm work-btn-secondary"
                  disabled={busy}
                  onClick={() =>
                    onRequestFriction("resolve_conflict", work, card, {
                      resolution: "compost_self",
                    })
                  }
                >
                  留旧（堆肥本项）
                </button>
                <button
                  type="button"
                  className="work-btn work-btn-sm work-btn-danger-soft"
                  disabled={busy}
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
                  className="work-btn work-btn-sm work-btn-secondary"
                  disabled={busy}
                  onClick={() =>
                    onRequestFriction("resolve_conflict", work, card, {
                      resolution: "keep_both",
                    })
                  }
                >
                  折中合并
                </button>
              </div>
            </div>
          )}

          {/* Contextual L2 Action Bar */}
          <div className="work-l2-action-bar">
            {!terminal && !isConflict && (
              <>
                {(
                  [
                    { status: "ready" as WorkStatus, label: "就绪", icon: CheckCircle2 },
                    { status: "active" as WorkStatus, label: "进行中", icon: Play },
                    { status: "review" as WorkStatus, label: "待审", icon: HelpCircle },
                    { status: "done" as WorkStatus, label: "完成", icon: CheckCircle2 },
                  ] as const
                )
                  .filter((opt) => opt.status !== work.status)
                  .slice(0, 3)
                  .map((opt) => (
                    <button
                      key={opt.status}
                      type="button"
                      className="work-btn work-btn-xs work-btn-secondary"
                      disabled={busy}
                      onClick={() =>
                        void onQuickAction({
                          workId: work.id,
                          action: "transition",
                          toStatus: opt.status,
                        })
                      }
                    >
                      <opt.icon size={11} />
                      <span>{opt.label}</span>
                    </button>
                  ))}

                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-secondary"
                  disabled={busy}
                  onClick={() => setRedirectOpen((v) => !v)}
                >
                  <RefreshCw size={11} />
                  <span>改向</span>
                </button>
              </>
            )}

            {terminal && (
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-secondary"
                disabled={busy}
                onClick={() =>
                  void onQuickAction({
                    workId: work.id,
                    action: "reopen",
                    toStatus: "ready",
                  })
                }
              >
                <RotateCcw size={11} />
                <span>重新打开</span>
              </button>
            )}

            <button
              type="button"
              className="work-btn work-btn-xs work-btn-secondary"
              disabled={busy}
              onClick={() => setArtifactFormOpen((v) => !v)}
            >
              <FilePlus2 size={11} />
              <span>添加产物/教训</span>
            </button>

            {work.workspaceMountId ? (
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-secondary"
                disabled={busy}
                onClick={() => void onMountWorkspace(work.id, "unmount")}
              >
                <FolderMinus size={11} />
                <span>卸载目录</span>
              </button>
            ) : (
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-secondary"
                disabled={busy}
                onClick={() => setMountFormOpen((v) => !v)}
              >
                <FolderGit2 size={11} />
                <span>挂载目录</span>
              </button>
            )}

            {work.status === "composted" && (
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-accent"
                disabled={busy}
                onClick={() => setInheritOpen((v) => !v)}
                data-testid={`work-inherit-trigger-${work.id}`}
              >
                <Sprout size={11} />
                <span>继承遗产到新项目</span>
              </button>
            )}

            {!terminal && (
              <>
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-ghost"
                  disabled={busy}
                  onClick={() => onRequestFriction("supersede", work, card)}
                >
                  <span>替代</span>
                </button>
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-danger-ghost"
                  disabled={busy}
                  onClick={() => onRequestFriction("compost", work, card)}
                >
                  <Archive size={11} />
                  <span>堆肥终止</span>
                </button>
              </>
            )}
          </div>

          {/* Inline Redirect Note Form */}
          {redirectOpen && (
            <div className="work-inline-panel">
              <input
                type="text"
                className="work-text-input"
                placeholder="输入改向指引（将写入不可变事件并退回就绪队列）…"
                value={redirectNote}
                onChange={(e) => setRedirectNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter") void handleRedirectSubmit();
                }}
              />
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-primary"
                disabled={busy || !redirectNote.trim()}
                onClick={() => void handleRedirectSubmit()}
              >
                提交改向
              </button>
            </div>
          )}

          {/* Inline Add Artifact / Lesson Form */}
          {artifactFormOpen && (
            <div className="work-inline-panel stacked">
              <div className="work-inline-row">
                <select
                  className="work-select-mini"
                  aria-label="产物类型"
                  value={artifactKind}
                  onChange={(e) => setArtifactKind(e.target.value as WorkArtifactKind)}
                >
                  {ARTIFACT_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {WORK_ARTIFACT_KIND_LABEL[k]}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  className="work-text-input"
                  placeholder="标题（例如：弱网重连重试策略教训）"
                  value={artifactTitle}
                  onChange={(e) => setArtifactTitle(e.target.value)}
                />
              </div>
              <textarea
                className="work-textarea"
                rows={2}
                placeholder="详细内容（支持 Markdown，将存入 CAS 供 L3 穿透与后续继承）"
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
                  disabled={busy || !artifactTitle.trim()}
                  onClick={() => void handleArtifactSubmit()}
                >
                  保存产物
                </button>
              </div>
            </div>
          )}

          {/* Inline Delayed Workspace Mount Form */}
          {mountFormOpen && (
            <div className="work-inline-panel stacked">
              <div className="work-inline-row">
                <select
                  className="work-select-mini"
                  aria-label="驱动类型"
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
                  placeholder="输入宿主机工作目录路径（如 ~/project/metis）"
                  value={mountPath}
                  onChange={(e) => setMountPath(e.target.value)}
                />
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-primary"
                  disabled={busy || !mountPath.trim()}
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
                      {ws.project} ({ws.cwd})
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Inline Heritage Inheritance Picker for Composted Works */}
          {inheritOpen && (
            <div className="work-inline-panel">
              <select
                className="work-select-input"
                aria-label="选择继承遗产的目标项目"
                value={inheritTargetId}
                onChange={(e) => setInheritTargetId(e.target.value)}
              >
                <option value="__new__">基于本项遗产创建全新 Work…</option>
                {activeInheritTargets.map((t) => (
                  <option key={t.id} value={t.id}>
                    注入到：{t.title} ({t.id})
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="work-btn work-btn-sm work-btn-primary"
                disabled={busy}
                onClick={() => void handleInheritSubmit()}
              >
                确认继承
              </button>
            </div>
          )}

          {selectionPop && (
            <SelectionPopover
              rect={selectionPop.rect}
              boundsRect={l2Ref.current?.getBoundingClientRect() ?? null}
              actions={[
                {
                  id: "ask-qa",
                  label: "就地追问 (Q&A)",
                  primary: true,
                  icon: <MessageSquareText size={12} />,
                  onSelect: () => {
                    const snippet = selectionPop.text;
                    setSelectionPop(null);
                    onOpenAsk(work, {
                      sourceKind: "card",
                      label: work.title,
                      excerpt: snippet,
                    });
                  },
                },
              ]}
              onDismiss={dismissSelection}
              testId="work-selection-popover"
            />
          )}
        </div>
      )}
    </article>
  );
}
