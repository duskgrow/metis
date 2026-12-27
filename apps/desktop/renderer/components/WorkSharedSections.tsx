import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Edit3,
  FileDiff,
  FileText,
  GitMerge,
  Lock,
  Play,
  Plus,
  RotateCcw,
  Sprout,
  Unlock,
  X,
} from "lucide-react";
import { useMetisBridge } from "../bridge/context";
import { buildSafeImageDataUrl } from "../bridge/media-attachments";
import type { ParsedFileReference } from "../bridge/path-utils";
import type {
  BridgePendingInteractionDto,
  SessionItem,
  WorkAcceptanceCheckDto,
  WorkArtifactDto,
  WorkArtifactId,
  WorkArtifactKind,
  WorkArtifactReadResponse,
  WorkConflictResolution,
  WorkEdgeDto,
  WorkGlassBoxCardDto,
  WorkId,
  WorkRecordDto,
  WorkStatus,
} from "../bridge/types";
import { DeliverablesCard } from "./DeliverablesCard";
import { MarkdownBody } from "./MarkdownBody";
import { WorkStatusMark } from "./WorkStatusMark";
import { isWorkSpecLocked } from "./bridge-view-utils";
import {
  MEDIA_ARTIFACT_PREVIEW_MAX_BYTES,
  WORK_ARTIFACT_KIND_LABEL,
  WORK_MAINLINE_STAGES,
  WORK_STAGE_SHORT_LABEL,
  WORK_STATUS_LABEL,
  buildDeliverablesFromSemanticDiff,
  formatRelativeIso,
  formatWorkEdgeSourceLabel,
  formatWorkRoleLabel,
  resolveMainlineStageIndex,
  type WorkMainlineStage,
} from "./work-view-utils";

// ---------------------------------------------------------------------------
// Shared Pure Helpers (Zero Stage Guessing, Unified Priority & Top-Level Routing)
// ---------------------------------------------------------------------------

export type WorkSectionKey = "acceptance" | "artifacts" | "subitems" | "spec";

export const UNLABELED_ARTIFACT_STAGE = "__unlabeled__" as const;
export type ArtifactStageGroupKey = WorkStatus | typeof UNLABELED_ARTIFACT_STAGE;

/**
 * Stage-aware section priority shared between WorkStageDrawer and WorkItemHomeView.
 * High-signal decision context floats to the top; low-frequency context folds below.
 */
export function getStageSectionOrder(
  status: WorkStatus,
): readonly WorkSectionKey[] {
  if (status === "shaping") {
    return ["spec", "artifacts", "acceptance", "subitems"];
  }
  if (status === "active" || status === "blocked" || status === "ready") {
    return ["subitems", "artifacts", "acceptance", "spec"];
  }
  if (status === "done" || status === "superseded" || status === "composted") {
    return ["artifacts", "acceptance", "subitems", "spec"];
  }
  // review (default): acceptance contract (attention first) -> stage artifacts -> subitems -> folded spec
  return ["acceptance", "artifacts", "subitems", "spec"];
}

export function isMainlineStage(
  status: WorkStatus | null | undefined,
): status is WorkMainlineStage {
  return (
    status === "shaping" ||
    status === "ready" ||
    status === "active" ||
    status === "review" ||
    status === "done"
  );
}

/**
 * Shared friction gate matching WorkStageDrawer / WorkLedgerView / WorkItemHomeView / ConversationPane.
 * Returns true whenever approving/completing the Work requires explicit `WorkFrictionConfirm`.
 */
export function requiresApproveFriction(
  work?: Pick<WorkRecordDto, "traits"> | null,
  card?: WorkGlassBoxCardDto | null,
): boolean {
  const primaryCardAction = card?.l1?.actions?.find((a) => a.primary);
  if (
    card?.kind === "conflict" ||
    card?.l1?.intentionalFriction === true ||
    card?.l1?.risk === "high" ||
    card?.l1?.risk === "critical" ||
    card?.l1?.reversible === false ||
    (primaryCardAction?.requiresChecklist?.length ?? 0) > 0
  ) {
    return true;
  }
  const traits = work?.traits;
  if (traits) {
    if (
      traits.intentionalFriction === true ||
      traits.reversible === false ||
      traits.risk === "high" ||
      traits.risk === "critical"
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Resolves the effective mainline stage indicator for a Work record (used for
 * the 5-step progress rail and default open artifact group).
 */
export function resolveEffectiveMainlineStage(
  work: Pick<WorkRecordDto, "status" | "liveExecution"> & {
    readonly traits?: WorkRecordDto["traits"];
  },
  runsCount = 0,
): WorkMainlineStage {
  if (isMainlineStage(work.status)) return work.status;
  if (work.status === "blocked") {
    const blockedFrom =
      work.traits && typeof work.traits.blockedFromStage === "string"
        ? (work.traits.blockedFromStage as WorkStatus)
        : null;
    if (isMainlineStage(blockedFrom)) {
      return blockedFrom;
    }
    if (isMainlineStage(work.liveExecution?.stage)) {
      return work.liveExecution.stage;
    }
    return runsCount > 0 ? "active" : "ready";
  }
  return "done";
}

function walkToTopLevelSession(
  start: SessionItem | undefined | null,
  sessionById: ReadonlyMap<string, SessionItem>,
): SessionItem | null {
  if (!start) return null;
  if (start.origin === "sidecar") return null;
  if (start.origin !== "subagent") return start;
  const visited = new Set<string>([start.id]);
  let cursor: SessionItem | undefined = start;
  while (cursor && cursor.origin === "subagent" && cursor.parentSessionId) {
    const pid = cursor.parentSessionId;
    if (visited.has(pid)) return null;
    visited.add(pid);
    const parent = sessionById.get(pid);
    if (!parent) return null;
    if (parent.origin === "sidecar") return null;
    if (parent.origin !== "subagent") return parent;
    cursor = parent;
  }
  return null;
}

/**
 * Strictly resolves the top-level primary session for a Work item.
 * Excludes `subagent` and `sidecar` sessions; if only a subagent is bound,
 * walks `parentSessionId` upward to locate its top-level main session.
 */
export function resolvePrimaryTopLevelSession(opts: {
  readonly activeSession?: SessionItem | null;
  readonly boundSessions?: readonly SessionItem[];
  readonly allSessions?: readonly SessionItem[];
  readonly preferredSessionId?: string | null;
}): SessionItem | null {
  const {
    activeSession = null,
    boundSessions = [],
    allSessions = [],
    preferredSessionId = null,
  } = opts;

  const sessionById = new Map<string, SessionItem>();
  for (const s of allSessions) sessionById.set(s.id, s);
  for (const s of boundSessions) {
    if (!sessionById.has(s.id)) sessionById.set(s.id, s);
  }
  if (activeSession && !sessionById.has(activeSession.id)) {
    sessionById.set(activeSession.id, activeSession);
  }

  // 1. Explicit preferred session ID (e.g., liveExecution.sessionId) walked to top-level
  if (preferredSessionId) {
    const preferred = walkToTopLevelSession(
      sessionById.get(preferredSessionId),
      sessionById,
    );
    if (preferred && !preferred.archived) return preferred;
  }

  // 2. Active session walked to top-level
  const activeTop = walkToTopLevelSession(activeSession, sessionById);
  if (activeTop && !activeTop.archived) return activeTop;

  // 3. Bound sessions — prefer non-archived top-level sessions (orchestrator / running first)
  const resolvedBound: SessionItem[] = [];
  const seenIds = new Set<string>();
  for (const s of boundSessions) {
    const top = walkToTopLevelSession(s, sessionById);
    if (!top || top.archived || seenIds.has(top.id)) continue;
    seenIds.add(top.id);
    resolvedBound.push(top);
  }

  if (resolvedBound.length > 0) {
    const rank = (s: SessionItem): number => {
      if (s.roleId === "orchestrator" && s.status === "running") return 0;
      if (s.roleId === "orchestrator") return 1;
      if (s.status === "approval" || s.status === "question") return 2;
      if (s.status === "running") return 3;
      return 4;
    };
    resolvedBound.sort(
      (a, b) => rank(a) - rank(b) || (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0),
    );
    return resolvedBound[0] ?? null;
  }

  // Aligned with server resolvePrimaryTopLevelSessionId:
  // NEVER fall back to archived, subagent, or sidecar sessions.
  return null;
}

/**
 * Normalizes backend `acceptanceChecks` with graceful fallback to legacy `work.acceptance`.
 */
export function normalizeAcceptanceChecks(
  work: Pick<WorkRecordDto, "acceptance" | "status" | "traits">,
  explicitChecks?: readonly WorkAcceptanceCheckDto[] | null,
): readonly WorkAcceptanceCheckDto[] {
  if (explicitChecks && explicitChecks.length > 0) {
    return explicitChecks;
  }
  const rawList = work.acceptance ?? [];
  if (rawList.length === 0) return [];
  const legacyDoneMap =
    work.traits?.acceptanceDone &&
    typeof work.traits.acceptanceDone === "object"
      ? (work.traits.acceptanceDone as Readonly<Record<string, unknown>>)
      : {};
  return rawList.map((text) => {
    if (work.status === "done" || legacyDoneMap[text] === true) {
      return {
        text,
        verdict: "verified" as const,
        evidence: work.status === "done" ? "已完成归档核验" : "已记录核验",
      };
    }
    if (work.status === "review") {
      return {
        text,
        verdict: "attention" as const,
        evidence: "待你确认",
      };
    }
    return { text, verdict: "pending" as const };
  });
}

export interface NormalizedArtifactItem {
  readonly id: WorkArtifactId;
  readonly kind: WorkArtifactKind;
  readonly title: string;
  /** Strictly preserves stamped `artifact.stage`; null/undefined stays unlabeled — NEVER guessed. */
  readonly stageKey: ArtifactStageGroupKey;
  readonly originRoleId?: string | null;
  readonly mimeType?: string | null;
  readonly l1Summary?: string;
  readonly createdAt?: string;
}

export function normalizeArtifactsWithoutGuessing(
  artifacts?: readonly WorkArtifactDto[] | null,
  artifactRefs?: WorkGlassBoxCardDto["l3"]["artifactRefs"] | null,
): readonly NormalizedArtifactItem[] {
  if (artifacts && artifacts.length > 0) {
    return artifacts.map((art) => ({
      id: art.id,
      kind: art.kind,
      title: art.title?.trim() || `${WORK_ARTIFACT_KIND_LABEL[art.kind]}产物`,
      stageKey: art.stage ?? UNLABELED_ARTIFACT_STAGE,
      originRoleId: art.originRoleId,
      mimeType: art.mimeType,
      l1Summary: art.l1Summary,
      createdAt: art.createdAt,
    }));
  }
  return (artifactRefs ?? []).map((ref) => ({
    id: ref.artifactId,
    kind: ref.kind,
    title: ref.title?.trim() || `${WORK_ARTIFACT_KIND_LABEL[ref.kind]}产物`,
    stageKey: ref.stage ?? UNLABELED_ARTIFACT_STAGE,
    originRoleId: ref.originRoleId,
    mimeType: ref.mimeType,
  }));
}

export function formatArtifactStageGroupLabel(
  stageKey: ArtifactStageGroupKey,
): string {
  if (stageKey === UNLABELED_ARTIFACT_STAGE) return "未标注阶段";
  if (isMainlineStage(stageKey)) {
    return `${WORK_STAGE_SHORT_LABEL[stageKey]}阶段`;
  }
  if (stageKey === "blocked") return "受阻阶段";
  return `${WORK_STATUS_LABEL[stageKey]}阶段`;
}

// ---------------------------------------------------------------------------
// SHARED COMPONENT 1: WorkStageBar (Calm 5-step progress + signal chip + actions)
// ---------------------------------------------------------------------------

export interface WorkStageBarProps {
  readonly work: WorkRecordDto;
  readonly variant: "thread" | "drawer" | "page";
  readonly acceptanceChecks?: readonly WorkAcceptanceCheckDto[];
  readonly childrenWorks?: readonly WorkRecordDto[];
  readonly artifactCount?: number;
  readonly runsCount?: number;
  readonly busy?: boolean;
  readonly workDockOpen?: boolean;
  readonly onOpenWorkDock?: () => void;
  readonly onApprove?: () => void;
  readonly onOpenSendBack?: (mode: "active" | "shaping") => void;
  readonly onTransition?: (nextStatus: WorkStatus) => void;
  readonly onDispatch?: () => void;
  readonly onOverrideBlock?: () => void;
  readonly onReopen?: () => void;
}

export function WorkStageBar({
  work,
  variant,
  acceptanceChecks,
  childrenWorks = [],
  artifactCount = 0,
  runsCount = 0,
  busy = false,
  workDockOpen = false,
  onOpenWorkDock,
  onApprove,
  onOpenSendBack,
  onTransition,
  onDispatch,
  onOverrideBlock,
  onReopen,
}: WorkStageBarProps) {
  const [sendBackMenuOpen, setSendBackMenuOpen] = useState(false);
  const menuWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setSendBackMenuOpen(false);
  }, [work.id, work.status]);

  useEffect(() => {
    if (!sendBackMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (menuWrapRef.current && target && !menuWrapRef.current.contains(target)) {
        setSendBackMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setSendBackMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [sendBackMenuOpen]);

  const effectiveStage = resolveEffectiveMainlineStage(work, runsCount);
  const currentIdx = resolveMainlineStageIndex(effectiveStage);
  const normalizedChecks = useMemo(
    () => normalizeAcceptanceChecks(work, acceptanceChecks),
    [acceptanceChecks, work],
  );

  const signalSummary = useMemo(() => {
    if (work.status === "review") {
      if (normalizedChecks.length > 0) {
        const verified = normalizedChecks.filter((c) => c.verdict === "verified").length;
        const attn = normalizedChecks.filter((c) => c.verdict === "attention").length;
        return attn > 0
          ? `${verified}/${normalizedChecks.length} 已自证 · ${attn} 待你确认`
          : `${verified}/${normalizedChecks.length} 已自证 · 待终审`;
      }
      return artifactCount > 0 ? `待你确认 · ${artifactCount} 份产物` : "待你确认";
    }
    if (work.status === "blocked") {
      return "前置依赖受阻";
    }
    if (work.status === "active") {
      if (childrenWorks.length > 0) {
        const doneSub = childrenWorks.filter((c) => c.status === "done").length;
        return `子事项 ${doneSub}/${childrenWorks.length} · 推进中`;
      }
      return work.liveExecution?.state === "running" ? "执行推进中" : "执行中";
    }
    if (work.status === "ready") {
      return "已就绪 · 待开始";
    }
    if (work.status === "shaping") {
      return work.liveExecution?.state === "discussing"
        ? "讨论方案中 · 自动派发暂停"
        : "立项中 · 待定稿方案";
    }
    if (work.status === "done") {
      return artifactCount > 0 ? `已归档 · ${artifactCount} 份留痕` : "已完成归档";
    }
    return WORK_STATUS_LABEL[work.status];
  }, [
    artifactCount,
    childrenWorks,
    normalizedChecks,
    work.liveExecution?.state,
    work.status,
  ]);

  const showActions = variant === "thread" || variant === "page";

  return (
    <div
      className={`wk-stage-bar variant-${variant}`}
      data-testid={`work-stage-bar-${variant}`}
      data-work-status={work.status}
    >
      <div className="wk-stage-rail" aria-label="事项主线阶段">
        {work.status === "blocked" && (
          <span className="wk-tag tone-warn" data-testid="work-stage-offrail-blocked">
            ⊗ 受阻
          </span>
        )}
        {(work.status === "superseded" || work.status === "composted") && (
          <span className="wk-tag tone-muted" data-testid="work-stage-offrail-terminal">
            {WORK_STATUS_LABEL[work.status]}
          </span>
        )}

        {WORK_MAINLINE_STAGES.map((stage, idx) => {
          const isCurrent =
            work.status !== "superseded" &&
            work.status !== "composted" &&
            effectiveStage === stage;
          const isPassed =
            work.status !== "blocked" &&
            work.status !== "superseded" &&
            work.status !== "composted" &&
            currentIdx > idx;
          const dotStatus =
            work.status === "blocked" && isCurrent ? "blocked" : stage;

          return (
            <span key={stage} className="wk-stage-step-wrap">
              {idx > 0 && (
                <span className="wk-stage-sep" aria-hidden="true">
                  ›
                </span>
              )}
              <span
                className={`wk-stage-node st-${dotStatus}${
                  isCurrent ? " is-current" : ""
                }${isPassed ? " is-passed" : ""}`}
                aria-current={isCurrent ? "step" : undefined}
                data-testid={`work-stage-node-${stage}`}
              >
                <span className="wk-stage-node-dot" aria-hidden="true" />
                <span>{WORK_STAGE_SHORT_LABEL[stage]}</span>
              </span>
            </span>
          );
        })}

        {variant === "thread" && onOpenWorkDock && (
          <button
            type="button"
            className={`wk-stage-signal-chip${workDockOpen ? " is-open" : ""}`}
            onClick={onOpenWorkDock}
            title="在右侧停靠栏查看事项详情与阶段产物"
            data-testid="thread-work-signal-chip"
          >
            <span>{signalSummary}</span>
          </button>
        )}
      </div>

      {showActions && (
        <div className="wk-stage-actions">
          {work.status === "review" && (
            <>
              {onApprove && (
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-primary"
                  disabled={busy}
                  onClick={onApprove}
                  data-testid={`work-stage-bar-approve-${variant}`}
                >
                  <Check size={11} aria-hidden="true" />
                  <span>确认通过</span>
                </button>
              )}
              {onOpenSendBack && (
                <div className="wk-split-menu-wrap" ref={menuWrapRef}>
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-secondary"
                    disabled={busy}
                    aria-expanded={sendBackMenuOpen}
                    aria-haspopup="menu"
                    onClick={() => setSendBackMenuOpen((v) => !v)}
                    data-testid={`work-stage-bar-sendback-trigger-${variant}`}
                  >
                    <span>退回</span>
                    <ChevronDown size={11} aria-hidden="true" />
                  </button>
                  {sendBackMenuOpen && (
                    <div
                      className="wk-split-menu-pop work-split-menu-pop"
                      role="menu"
                      data-testid={`work-stage-bar-sendback-menu-${variant}`}
                    >
                      <button
                        type="button"
                        role="menuitem"
                        className="wk-split-menu-item"
                        onClick={() => {
                          setSendBackMenuOpen(false);
                          onOpenSendBack("active");
                        }}
                        data-testid="work-sendback-opt-active"
                      >
                        <strong>
                          <span className="wk-st-dot st-active" aria-hidden="true" />
                          <span>退回修改 → 执行</span>
                        </strong>
                        <span>方案无误，带反馈交回主对话继续调整实现</span>
                      </button>
                      <button
                        type="button"
                        role="menuitem"
                        className="wk-split-menu-item"
                        onClick={() => {
                          setSendBackMenuOpen(false);
                          onOpenSendBack("shaping");
                        }}
                        data-testid="work-sendback-opt-shaping"
                      >
                        <strong>
                          <span className="wk-st-dot st-shaping" aria-hidden="true" />
                          <span>重议方案 → 立项</span>
                        </strong>
                        <span>设计本身有问题，暂停派发并在主对话重议</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </>
          )}

          {work.status === "shaping" && onTransition && (
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-primary"
              disabled={busy}
              onClick={() => onTransition("active")}
              data-testid={`work-stage-bar-advance-${variant}`}
            >
              <span>方案已定 · 执行</span>
            </button>
          )}

          {work.status === "ready" && (onDispatch || onTransition) && (
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-primary"
              disabled={busy}
              onClick={() => {
                if (onDispatch) onDispatch();
                else onTransition?.("active");
              }}
              data-testid={`work-stage-bar-dispatch-${variant}`}
            >
              <Play size={11} aria-hidden="true" />
              <span>{onDispatch ? "派发执行" : "开始执行"}</span>
            </button>
          )}

          {work.status === "active" && onTransition && (
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-secondary"
              disabled={busy}
              onClick={() => onTransition("review")}
              data-testid={`work-stage-bar-submit-review-${variant}`}
            >
              <span>提交验收</span>
            </button>
          )}

          {work.status === "blocked" && onOverrideBlock && (
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-secondary"
              disabled={busy}
              onClick={onOverrideBlock}
              data-testid={`work-stage-bar-override-block-${variant}`}
            >
              <span>忽略误阻塞</span>
            </button>
          )}

          {(work.status === "done" ||
            work.status === "superseded" ||
            work.status === "composted") &&
            (onReopen || onOpenSendBack) && (
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-secondary"
                disabled={busy}
                onClick={() => {
                  if (onReopen) onReopen();
                  else onOpenSendBack?.("active");
                }}
                data-testid={`work-stage-bar-reopen-${variant}`}
              >
                <RotateCcw size={11} aria-hidden="true" />
                <span>重新打开</span>
              </button>
            )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// SHARED COMPONENT 2: WorkSendBackModal (Unified 2-way Send-Back + Follow-up)
// ---------------------------------------------------------------------------

export interface WorkSendBackSubmitPayload {
  readonly toStatus: "active" | "shaping";
  readonly note: string;
  readonly criterion?: string;
  readonly dispatchFollowup: boolean;
}

export interface WorkSendBackResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly deliveredToSessionId?: string | null;
  readonly followupError?: string | null;
}

export interface WorkSendBackModalProps {
  readonly open: boolean;
  readonly workTitle: string;
  readonly initialMode?: "active" | "shaping";
  readonly criterion?: string | null;
  readonly busy?: boolean;
  readonly onClose: () => void;
  readonly onSubmit: (
    payload: WorkSendBackSubmitPayload,
  ) => Promise<WorkSendBackResult | void>;
}

export function WorkSendBackModal({
  open,
  workTitle,
  initialMode = "active",
  criterion = null,
  busy = false,
  onClose,
  onSubmit,
}: WorkSendBackModalProps) {
  const [mode, setMode] = useState<"active" | "shaping">(initialMode);
  const [note, setNote] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setMode(initialMode);
    setNote(
      criterion
        ? `关于「${criterion.slice(0, 32)}${criterion.length > 32 ? "…" : ""}」需要调整：`
        : "",
    );
    setError(null);
    setSubmitting(false);
    const id = window.setTimeout(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(el.value.length, el.value.length);
      }
    }, 20);
    return () => window.clearTimeout(id);
  }, [criterion, initialMode, open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (!submitting) onClose();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [onClose, open, submitting]);

  if (!open) return null;

  const isWorking = busy || submitting;

  const handleConfirm = async () => {
    if (isWorking) return;
    const trimmed = note.trim();
    const effectiveNote =
      trimmed ||
      (mode === "shaping" ? "方案设计需重新对齐" : "请按反馈意见继续修改实现");
    setSubmitting(true);
    setError(null);
    try {
      const res = await onSubmit({
        toStatus: mode,
        note: effectiveNote,
        ...(criterion ? { criterion } : {}),
        dispatchFollowup: true,
      });
      if (res && !res.ok) {
        setError(res.error ?? "退回操作失败，请重试");
        return;
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "退回操作失败");
    } finally {
      setSubmitting(false);
    }
  };

  const modalNode = (
    <div
      className="work-modal-backdrop"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !isWorking) onClose();
      }}
      data-testid="work-sendback-modal"
    >
      <div
        className="wk-sendback-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="wk-sendback-title"
      >
        <div className="wk-sendback-head">
          <div className="wk-sendback-head-copy">
            <h3 id="wk-sendback-title" className="wk-sendback-title">
              退回并送入主对话处理
            </h3>
            <span className="wk-sendback-sub" title={workTitle}>
              {workTitle}
            </span>
          </div>
          <button
            type="button"
            className="work-icon-btn"
            disabled={isWorking}
            onClick={onClose}
            aria-label="关闭退回弹窗"
          >
            <X size={14} />
          </button>
        </div>

        <div className="wk-mode-grid" role="radiogroup" aria-label="退回方式">
          <button
            type="button"
            role="radio"
            aria-checked={mode === "active"}
            className={`wk-mode-card${mode === "active" ? " is-selected" : ""}`}
            onClick={() => setMode("active")}
            data-testid="work-sendback-mode-active"
          >
            <strong>
              <span className="wk-st-dot st-active" aria-hidden="true" />
              <span>退回修改 → 执行</span>
            </strong>
            <span>方案方向无误，带反馈交回主对话继续调整实现。</span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={mode === "shaping"}
            className={`wk-mode-card${mode === "shaping" ? " is-selected" : ""}`}
            onClick={() => setMode("shaping")}
            data-testid="work-sendback-mode-shaping"
          >
            <strong>
              <span className="wk-st-dot st-shaping" aria-hidden="true" />
              <span>重议方案 → 立项</span>
            </strong>
            <span>设计本身存在问题，暂停自动派发并在主对话重议方案。</span>
          </button>
        </div>

        {criterion && (
          <div
            className="wk-sendback-criterion"
            data-testid="work-sendback-criterion-banner"
          >
            <strong>关联验收标准：</strong>
            <span>{criterion}</span>
          </div>
        )}

        <textarea
          ref={textareaRef}
          className="wk-sendback-textarea"
          rows={3}
          value={note}
          disabled={isWorking}
          onChange={(e) => setNote(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return;
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              void handleConfirm();
            }
          }}
          placeholder="写一句具体问题或调整要求（自动写入记录并送入主对话）…"
          data-testid="work-sendback-input"
        />

        {error && (
          <div className="work-inline-error" role="alert">
            {error}
          </div>
        )}

        <div className="wk-sendback-foot">
          <span className="wk-sendback-tip">
            {mode === "shaping"
              ? "将退回「立项」、暂停自动派发，并自动送入主对话重议"
              : "将退回「执行」，并把你的意见直接送入主对话继续修改"}
          </span>
          <div className="wk-sendback-btns">
            <button
              type="button"
              className="work-btn work-btn-sm work-btn-secondary"
              disabled={isWorking}
              onClick={onClose}
            >
              取消
            </button>
            <button
              type="button"
              className="work-btn work-btn-sm work-btn-primary"
              disabled={isWorking}
              onClick={() => void handleConfirm()}
              data-testid="work-sendback-confirm"
            >
              {isWorking ? "提交中…" : "确认退回并发送"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(modalNode, document.body);
  }
  return modalNode;
}

// ---------------------------------------------------------------------------
// SHARED COMPONENT 3: WorkInlineDecisionStrip (Flat, Zero-Nesting Banner)
// ---------------------------------------------------------------------------

export interface WorkInlineDecisionStripProps {
  readonly work: WorkRecordDto;
  readonly card?: WorkGlassBoxCardDto | null;
  readonly acceptanceChecks?: readonly WorkAcceptanceCheckDto[];
  readonly incomingBlockers?: readonly WorkEdgeDto[];
  readonly worksById?: ReadonlyMap<WorkId, WorkRecordDto>;
  readonly replacementWorkId?: WorkId | null;
  readonly sessionPendingItems?: readonly BridgePendingInteractionDto[];
  readonly showActions?: boolean;
  readonly busy?: boolean;
  readonly fsrsMeta?: string;
  readonly lifeMeta?: string;
  readonly onApprove?: () => void;
  readonly onOpenSendBack?: (mode: "active" | "shaping") => void;
  readonly onTransition?: (nextStatus: WorkStatus) => void;
  readonly onOverrideBlock?: (blockerWorkId?: WorkId) => void;
  readonly onSelectWork?: (workId: WorkId) => void;
  readonly onSelectSession?: (sessionId: string) => void;
  readonly onReawaken?: () => void;
  readonly onOpenInherit?: () => void;
  readonly onResolveConflict?: (resolution: WorkConflictResolution) => void;
}

export function WorkInlineDecisionStrip({
  work,
  card = null,
  acceptanceChecks,
  incomingBlockers = [],
  worksById,
  replacementWorkId = null,
  sessionPendingItems = [],
  showActions = true,
  busy = false,
  fsrsMeta = "",
  lifeMeta = "",
  onApprove,
  onOpenSendBack,
  onTransition,
  onOverrideBlock,
  onSelectWork,
  onSelectSession,
  onReawaken,
  onOpenInherit,
  onResolveConflict,
}: WorkInlineDecisionStripProps) {
  const [sendBackMenuOpen, setSendBackMenuOpen] = useState(false);
  const menuWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setSendBackMenuOpen(false);
  }, [work.id, work.status]);

  useEffect(() => {
    if (!sendBackMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (menuWrapRef.current && target && !menuWrapRef.current.contains(target)) {
        setSendBackMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setSendBackMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [sendBackMenuOpen]);

  const isConflict = card?.kind === "conflict";
  const checks = useMemo(
    () => normalizeAcceptanceChecks(work, acceptanceChecks),
    [acceptanceChecks, work],
  );
  const verifiedCount = checks.filter((c) => c.verdict === "verified").length;
  const attentionCount = checks.filter((c) => c.verdict === "attention").length;

  const liveSessionBlockers = sessionPendingItems.filter(
    (p) =>
      p.kind === "session_approval" ||
      p.kind === "session_question" ||
      p.kind === "session_elicitation",
  );

  const strips: React.ReactNode[] = [];

  // Compact flat callout when bound session has a live blocking approval/question (NO box-in-box PendingEnvelopeCard!)
  if (liveSessionBlockers.length > 0) {
    const first = liveSessionBlockers[0]!;
    strips.push(
      <div
        key="session-pending"
        className="wk-inline-decision-strip st-blocked"
        data-testid="work-inline-session-pending"
      >
        <div className="wk-inline-decision-text">
          <span className="wk-inline-decision-title">
            {first.kind === "session_approval"
              ? "主对话等待执行审批"
              : first.kind === "session_question"
                ? "主对话等待你的回复"
                : "主对话等待补充信息"}
            {liveSessionBlockers.length > 1
              ? `（共 ${liveSessionBlockers.length} 项）`
              : ""}
          </span>
          {(first.prompt || first.impact) && (
            <span className="wk-inline-decision-sub">
              {first.prompt || first.impact}
            </span>
          )}
        </div>
        {first.source.sessionId && onSelectSession && (
          <div className="wk-inline-decision-btns">
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-primary"
              onClick={() => onSelectSession(first.source.sessionId!)}
              data-testid="work-inline-session-pending-go"
            >
              前往对话处理 →
            </button>
          </div>
        )}
      </div>,
    );
  }

  if (isConflict) {
    strips.push(
      <div
        key="conflict"
        className="wk-inline-decision-strip st-blocked"
        data-testid={`work-conflict-strip-${work.id}`}
      >
        <div className="wk-inline-decision-text">
          <span className="wk-inline-decision-title">
            <GitMerge size={12} aria-hidden="true" />
            <span>存在方案分歧，需人工裁决</span>
          </span>
          {card?.l1.deltaLine && (
            <span className="wk-inline-decision-sub">{card.l1.deltaLine}</span>
          )}
        </div>
        {onResolveConflict && (
          <div className="wk-inline-decision-btns">
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-secondary"
              disabled={busy}
              onClick={() => onResolveConflict("compost_self")}
            >
              留旧（放弃当前）
            </button>
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-danger-soft"
              disabled={busy}
              onClick={() => onResolveConflict("supersede_peer")}
            >
              留新（替代对端）
            </button>
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-secondary"
              disabled={busy}
              onClick={() => onResolveConflict("keep_both")}
            >
              折中保留
            </button>
          </div>
        )}
      </div>,
    );
  } else if (work.status === "review") {
    const subText =
      checks.length > 0
        ? attentionCount > 0
          ? `${verifiedCount}/${checks.length} 项已自动核验，仅 ${attentionCount} 项需你确认`
          : `${verifiedCount}/${checks.length} 项已自动核验，请完成最终确认`
        : card?.l1.deltaLine || "请复核下方验收标准与当前阶段产物";
    strips.push(
      <div
        key="review"
        className="wk-inline-decision-strip st-review"
        data-testid="work-inline-decision-review"
      >
        <div className="wk-inline-decision-text">
          <span className="wk-inline-decision-title">等待你最终确认</span>
          <span className="wk-inline-decision-sub">{subText}</span>
        </div>
        {showActions && (onApprove || onOpenSendBack) && (
          <div className="wk-inline-decision-btns">
            {onApprove && (
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-primary"
                disabled={busy}
                onClick={onApprove}
                data-testid="work-decision-approve"
              >
                <Check size={11} aria-hidden="true" />
                <span>确认通过</span>
              </button>
            )}
            {onOpenSendBack && (
              <div className="wk-split-menu-wrap" ref={menuWrapRef}>
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-secondary"
                  disabled={busy}
                  aria-expanded={sendBackMenuOpen}
                  aria-haspopup="menu"
                  onClick={() => setSendBackMenuOpen((v) => !v)}
                  data-testid="work-decision-sendback-trigger"
                >
                  <span>退回</span>
                  <ChevronDown size={11} aria-hidden="true" />
                </button>
                {sendBackMenuOpen && (
                  <div
                    className="wk-split-menu-pop work-split-menu-pop"
                    role="menu"
                    data-testid="work-decision-sendback-menu"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      className="wk-split-menu-item"
                      onClick={() => {
                        setSendBackMenuOpen(false);
                        onOpenSendBack("active");
                      }}
                    >
                      <strong>
                        <span className="wk-st-dot st-active" aria-hidden="true" />
                        <span>退回修改 → 执行</span>
                      </strong>
                      <span>方案无误，带反馈交回主对话继续修实现</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="wk-split-menu-item"
                      onClick={() => {
                        setSendBackMenuOpen(false);
                        onOpenSendBack("shaping");
                      }}
                    >
                      <strong>
                        <span className="wk-st-dot st-shaping" aria-hidden="true" />
                        <span>重议方案 → 立项</span>
                      </strong>
                      <span>设计本身有问题，暂停派发并在主对话重议</span>
                    </button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>,
    );
  } else if (work.status === "blocked") {
    strips.push(
      <div
        key="blocked"
        className="wk-inline-decision-strip st-blocked is-stacked"
        data-testid="work-stage-blocked-banner"
      >
        <div className="wk-inline-decision-text">
          <span className="wk-inline-decision-title">
            <AlertTriangle size={12} aria-hidden="true" />
            <span>
              {incomingBlockers.length > 0
                ? `受阻：存在 ${incomingBlockers.length} 项未完成前置依赖`
                : "受阻：等待前置条件解除"}
            </span>
          </span>
          {incomingBlockers.length === 0 && (
            <span className="wk-inline-decision-sub">
              {card?.l1.deltaLine || "当前被外部前置条件阻塞"}
            </span>
          )}
        </div>
        {incomingBlockers.length > 0 ? (
          <div className="work-stage-blockers-list">
            {incomingBlockers.map((edge) => {
              const upstream = worksById?.get(edge.fromId);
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
                  {onOverrideBlock && (
                    <button
                      type="button"
                      className="work-btn work-btn-xs work-btn-secondary"
                      disabled={busy}
                      onClick={() => onOverrideBlock(edge.fromId)}
                      data-testid={`work-override-block-${edge.fromId}`}
                    >
                      忽略误阻塞
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          showActions &&
          onOverrideBlock && (
            <div className="wk-inline-decision-btns">
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-secondary"
                disabled={busy}
                onClick={() => onOverrideBlock(undefined)}
                data-testid="work-override-block-generic"
              >
                忽略误阻塞
              </button>
            </div>
          )
        )}
      </div>,
    );
  } else if (work.status === "shaping") {
    const isDiscussing = work.liveExecution?.state === "discussing";
    strips.push(
      <div
        key="shaping"
        className="wk-inline-decision-strip st-shaping"
        data-testid="work-inline-decision-shaping"
      >
        <div className="wk-inline-decision-text">
          <span className="wk-inline-decision-title">
            {isDiscussing ? "立项讨论中 · 自动派发已暂停" : "立项阶段 · 待定稿方案"}
          </span>
          <span className="wk-inline-decision-sub">
            {work.liveExecution?.summary ||
              "请先确认下方「方案说明」，定稿后一键推进执行"}
          </span>
        </div>
        {showActions && onTransition && (
          <div className="wk-inline-decision-btns">
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-primary"
              disabled={busy}
              onClick={() => onTransition(isDiscussing ? "active" : "ready")}
              data-testid="work-stage-action-ready"
            >
              {isDiscussing ? "方案已定 · 执行" : "方案已定 → 就绪"}
            </button>
          </div>
        )}
      </div>,
    );
  } else if (work.status === "composted" || work.status === "superseded") {
    strips.push(
      <div
        key="terminal"
        className="wk-inline-decision-strip st-shaping"
        data-testid="work-stage-terminal-banner"
      >
        <div className="wk-inline-decision-text">
          <span className="wk-inline-decision-title">
            {work.status === "superseded"
              ? "该事项已被新方案替代"
              : "该事项已放弃并归档，保留经验可供复用"}
          </span>
          <span className="wk-inline-decision-sub">
            历史方案说明与教训已归档，可随时复用至新事项
          </span>
        </div>
        <div className="wk-inline-decision-btns">
          {replacementWorkId && onSelectWork && (
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-secondary"
              onClick={() => onSelectWork(replacementWorkId)}
            >
              查看替代项 →
            </button>
          )}
          {onOpenInherit && (
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-accent"
              disabled={busy}
              onClick={onOpenInherit}
              data-testid={`work-inherit-trigger-${work.id}`}
            >
              <Sprout size={11} aria-hidden="true" />
              <span>复用经验</span>
            </button>
          )}
        </div>
      </div>,
    );
  } else if (work.status === "done") {
    strips.push(
      <div
        key="done"
        className="wk-inline-decision-strip st-done"
        data-testid={
          work.cadence !== "once"
            ? "work-stage-cycle-banner"
            : "work-inline-decision-done"
        }
      >
        <div className="wk-inline-decision-text">
          <span className="wk-inline-decision-title">
            {work.cadence !== "once"
              ? "已完成本轮 · 到期自动回「就绪」"
              : "已验收通过并归档完成"}
          </span>
          <span className="wk-inline-decision-sub">
            {fsrsMeta || lifeMeta || "所有阶段产物与验证回执已留痕"}
          </span>
        </div>
        {work.cadence !== "once" && onReawaken && (
          <div className="wk-inline-decision-btns">
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-secondary"
              disabled={busy}
              onClick={onReawaken}
              data-testid={`work-reawaken-${work.id}`}
            >
              <RotateCcw size={11} aria-hidden="true" />
              <span>立即唤醒</span>
            </button>
          </div>
        )}
      </div>,
    );
  }

  if (strips.length === 0) return null;
  return <div className="wk-decision-stack">{strips}</div>;
}

// ---------------------------------------------------------------------------
// SHARED COMPONENT 4: WorkAcceptanceSection (Read-only Self-Verified Contract Board)
// ---------------------------------------------------------------------------

export interface WorkAcceptanceSectionProps {
  readonly work: WorkRecordDto;
  readonly acceptanceChecks?: readonly WorkAcceptanceCheckDto[];
  readonly busy?: boolean;
  readonly onJumpArtifact?: (artifactId: WorkArtifactId) => void;
  readonly onFlagCriterion?: (criterionText: string) => void;
}

export function WorkAcceptanceSection({
  work,
  acceptanceChecks,
  busy = false,
  onJumpArtifact,
  onFlagCriterion,
}: WorkAcceptanceSectionProps) {
  const [showVerified, setShowVerified] = useState(false);

  useEffect(() => {
    setShowVerified(false);
  }, [work.id, work.status]);

  const checks = useMemo(
    () => normalizeAcceptanceChecks(work, acceptanceChecks),
    [acceptanceChecks, work],
  );

  if (checks.length === 0) return null;

  const attentionItems = checks.filter((c) => c.verdict === "attention");
  const pendingItems = checks.filter((c) => c.verdict === "pending");
  const verifiedItems = checks.filter((c) => c.verdict === "verified");
  const shouldCollapseVerified =
    verifiedItems.length > 0 &&
    (work.status === "review" ||
      work.status === "done" ||
      attentionItems.length > 0);

  const renderRow = (item: WorkAcceptanceCheckDto, idx: number) => {
    const isAttn = item.verdict === "attention";
    const isVerified = item.verdict === "verified";
    return (
      <div
        key={`${item.text}-${idx}`}
        className={`wk-acc-row${isAttn ? " is-attention" : ""}${
          isVerified ? " is-verified" : ""
        }`}
        data-verdict={item.verdict}
        data-testid="work-acceptance-row"
      >
        <span className={`wk-acc-icon is-${item.verdict}`} aria-hidden="true">
          {isAttn ? "◎" : isVerified ? "✓" : "○"}
        </span>
        <div className="wk-acc-main">
          <div className="wk-acc-text">{item.text}</div>
          <div className="wk-acc-meta">
            <span className="wk-acc-evidence">
              {isAttn && (
                <span className="wk-acc-attn-label">待你确认</span>
              )}
              {isAttn && item.evidence && (
                <span aria-hidden="true"> · </span>
              )}
              {item.evidence ? (
                item.artifactId && onJumpArtifact ? (
                  <button
                    type="button"
                    className="work-link-btn wk-acc-evidence-link"
                    onClick={() => onJumpArtifact(item.artifactId!)}
                    data-testid={`work-acc-evidence-${item.artifactId}`}
                  >
                    {item.evidence}
                  </button>
                ) : (
                  <span>{item.evidence}</span>
                )
              ) : isVerified ? (
                <span>已自动核验</span>
              ) : (
                <span>待执行验证</span>
              )}
            </span>
            {onFlagCriterion && work.status !== "composted" && work.status !== "superseded" && (
              <button
                type="button"
                className="wk-acc-flag-btn"
                disabled={busy}
                onClick={() => onFlagCriterion(item.text)}
                data-testid="work-acc-flag-btn"
              >
                指出问题 →
              </button>
            )}
          </div>
        </div>
      </div>
    );
  };

  return (
    <section
      className="wk-section"
      data-testid="work-stage-acceptance"
      aria-label="验收标准"
    >
      <div className="wk-sec-head">
        <span className="wk-sec-title">
          <span>验收标准</span>
          <span
            className={`wk-tag tnum${
              verifiedItems.length === checks.length ? " tone-ok" : ""
            }`}
          >
            {verifiedItems.length}/{checks.length} 已自证
          </span>
        </span>
        <span className="wk-sec-hint">无需手打钩 · 有问题直接退回</span>
      </div>

      <div className="wk-acc-list">
        {attentionItems.map((item, idx) => renderRow(item, idx))}
        {pendingItems.map((item, idx) =>
          renderRow(item, attentionItems.length + idx),
        )}
        {verifiedItems.length > 0 &&
          (shouldCollapseVerified && !showVerified ? (
            <button
              type="button"
              className="wk-acc-collapsed-verified"
              aria-expanded={false}
              onClick={() => setShowVerified(true)}
              data-testid="work-acc-expand-verified"
            >
              <span>
                <span className="wk-acc-ok-mark" aria-hidden="true">
                  ✓
                </span>
                {attentionItems.length > 0 || pendingItems.length > 0
                  ? `其余 ${verifiedItems.length} 项已由自动化门禁与独立审查核验通过`
                  : `全部 ${verifiedItems.length} 项已由自动化门禁与独立审查核验通过`}
              </span>
              <span className="wk-sec-hint">展开查看 ▸</span>
            </button>
          ) : (
            <>
              {verifiedItems.map((item, idx) =>
                renderRow(
                  item,
                  attentionItems.length + pendingItems.length + idx,
                ),
              )}
              {shouldCollapseVerified && (
                <button
                  type="button"
                  className="work-link-btn wk-acc-collapse-link"
                  onClick={() => setShowVerified(false)}
                  data-testid="work-acc-collapse-verified"
                >
                  收起已自动核验项 ({verifiedItems.length})
                </button>
              )}
            </>
          ))}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// SHARED COMPONENT 5: WorkStageArtifactsSection (In-Place Stage Accordions)
// ---------------------------------------------------------------------------

export interface WorkStageArtifactsSectionProps {
  readonly nodeId: string;
  readonly work: WorkRecordDto;
  readonly card?: WorkGlassBoxCardDto | null;
  readonly artifacts?: readonly WorkArtifactDto[];
  readonly runsCount?: number;
  readonly effectiveCwd?: string;
  readonly supportsDiff?: boolean;
  readonly codeWorkspaceEnabled?: boolean;
  readonly focusedArtifactId?: WorkArtifactId | null;
  readonly focusedArtifactNonce?: number;
  readonly onOpenInspector?: () => void;
  readonly onOpenFile?: (target: ParsedFileReference) => void;
  readonly resolveImageSrc?: (src: string) => Promise<string | null>;
}

const STAGE_REVERSE_ORDER: readonly ArtifactStageGroupKey[] = [
  "done",
  "review",
  "active",
  "ready",
  "shaping",
  "blocked",
  "superseded",
  "composted",
  UNLABELED_ARTIFACT_STAGE,
];

export function WorkStageArtifactsSection({
  nodeId,
  work,
  card = null,
  artifacts,
  runsCount = 0,
  effectiveCwd,
  supportsDiff = false,
  codeWorkspaceEnabled = true,
  focusedArtifactId = null,
  focusedArtifactNonce = 0,
  onOpenInspector,
  onOpenFile,
  resolveImageSrc,
}: WorkStageArtifactsSectionProps) {
  const { bridge } = useMetisBridge();
  const currentStage = resolveEffectiveMainlineStage(work, runsCount);

  const items = useMemo(
    () => normalizeArtifactsWithoutGuessing(artifacts, card?.l3?.artifactRefs),
    [artifacts, card?.l3?.artifactRefs],
  );

  const groupedStages = useMemo(() => {
    const byStage = new Map<ArtifactStageGroupKey, NormalizedArtifactItem[]>();
    for (const item of items) {
      const list = byStage.get(item.stageKey) ?? [];
      list.push(item);
      byStage.set(item.stageKey, list);
    }
    const order: ArtifactStageGroupKey[] = [
      currentStage,
      ...STAGE_REVERSE_ORDER.filter((s) => s !== currentStage),
    ];
    return order
      .filter((key) => (byStage.get(key)?.length ?? 0) > 0)
      .map((key) => ({
        stageKey: key,
        isCurrent: key === currentStage,
        items: byStage.get(key)!,
      }));
  }, [currentStage, items]);

  const defaultOpenStageKey = useMemo(() => {
    if (groupedStages.some((g) => g.stageKey === currentStage)) {
      return currentStage;
    }
    return groupedStages[0]?.stageKey ?? currentStage;
  }, [currentStage, groupedStages]);

  const [openStages, setOpenStages] = useState<Record<string, boolean>>(() => ({
    [defaultOpenStageKey]: true,
  }));
  const [expandedArtId, setExpandedArtId] = useState<WorkArtifactId | null>(null);
  const [artifactReadMap, setArtifactReadMap] = useState<
    Record<string, WorkArtifactReadResponse>
  >({});
  const [artifactLoadingId, setArtifactLoadingId] =
    useState<WorkArtifactId | null>(null);
  const [artifactErrorMap, setArtifactErrorMap] = useState<
    Record<string, string>
  >({});

  const mountedRef = useRef(true);
  const reqSeqRef = useRef(0);
  const scopeKeyRef = useRef(`${nodeId}::${work.id}`);
  scopeKeyRef.current = `${nodeId}::${work.id}`;
  const artifactReadMapRef = useRef(artifactReadMap);
  artifactReadMapRef.current = artifactReadMap;
  const lastHandledNonceRef = useRef<number>(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset cached artifact reads/errors & invalidate in-flight requests on host/work switch
  useEffect(() => {
    reqSeqRef.current += 1;
    lastHandledNonceRef.current = 0;
    setArtifactReadMap({});
    setArtifactErrorMap({});
    setArtifactLoadingId(null);
    setExpandedArtId(null);
  }, [nodeId, work.id]);

  // Reset accordion defaults when switching work or changing stage:
  // Current stage open (or first non-empty group if current stage has no artifacts yet);
  // earlier stages collapsed into 1-row accordions.
  useEffect(() => {
    setOpenStages({ [defaultOpenStageKey]: true });
    setExpandedArtId(null);
  }, [work.id, defaultOpenStageKey]);

  const loadArtifactContent = useCallback(
    async (artId: WorkArtifactId, kind: WorkArtifactKind) => {
      const reqScope = `${nodeId}::${work.id}`;
      const seq = (reqSeqRef.current += 1);
      if (!bridge.readWorkArtifact || !nodeId) {
        if (mountedRef.current && scopeKeyRef.current === reqScope) {
          setArtifactErrorMap((prev) => ({
            ...prev,
            [artId]: "当前桥接不支持读取产物内容",
          }));
        }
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
        if (
          !mountedRef.current ||
          scopeKeyRef.current !== reqScope ||
          reqSeqRef.current !== seq
        ) {
          return;
        }
        if (res.ok && res.data && res.data.cas) {
          setArtifactReadMap((prev) => ({ ...prev, [artId]: res.data! }));
        } else {
          setArtifactErrorMap((prev) => ({
            ...prev,
            [artId]: res.error ?? "未能读取该产物原始内容",
          }));
        }
      } catch (err) {
        if (
          !mountedRef.current ||
          scopeKeyRef.current !== reqScope ||
          reqSeqRef.current !== seq
        ) {
          return;
        }
        setArtifactErrorMap((prev) => ({
          ...prev,
          [artId]: err instanceof Error ? err.message : "读取产物失败",
        }));
      } finally {
        if (
          mountedRef.current &&
          scopeKeyRef.current === reqScope &&
          reqSeqRef.current === seq
        ) {
          setArtifactLoadingId((cur) => (cur === artId ? null : cur));
        }
      }
    },
    [bridge, nodeId, work.id],
  );

  // Support clicking an evidence link in WorkAcceptanceSection to expand its stage & artifact in-place.
  // Tracks lastHandledNonceRef and excludes artifactReadMap from deps so expanding a second artifact
  // never snaps expandedArtId back to the previously jumped evidence artifact.
  useEffect(() => {
    if (!focusedArtifactId || focusedArtifactNonce <= 0) return;
    if (lastHandledNonceRef.current === focusedArtifactNonce) return;
    const hit = items.find((a) => a.id === focusedArtifactId);
    if (!hit) return;
    lastHandledNonceRef.current = focusedArtifactNonce;
    setOpenStages((prev) => ({ ...prev, [hit.stageKey]: true }));
    setExpandedArtId(hit.id);
    if (!artifactReadMapRef.current[hit.id]) {
      void loadArtifactContent(hit.id, hit.kind);
    }
  }, [focusedArtifactId, focusedArtifactNonce, items, loadArtifactContent]);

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

  const deliverables = useMemo(
    () => buildDeliverablesFromSemanticDiff(card?.l2?.semanticDiffChunks ?? []),
    [card?.l2?.semanticDiffChunks],
  );

  return (
    <section
      className="wk-section"
      data-testid="work-stage-artifacts"
      aria-label="阶段产物"
    >
      <div className="wk-sec-head">
        <span className="wk-sec-title">
          <FileText size={12} aria-hidden="true" />
          <span>阶段产物</span>
          <span className="wk-tag tnum">{items.length}</span>
        </span>
        <div className="wk-sec-head-right">
          {codeWorkspaceEnabled && effectiveCwd && onOpenInspector ? (
            <button
              type="button"
              className="work-link-btn"
              onClick={onOpenInspector}
              data-testid="work-stage-open-inspector"
            >
              {supportsDiff ? (
                <FileDiff size={11} aria-hidden="true" />
              ) : (
                <FileText size={11} aria-hidden="true" />
              )}
              <span>{supportsDiff ? "查看文件与 Diff" : "查看文件"}</span>
            </button>
          ) : (
            groupedStages.length > 1 && (
              <span className="wk-sec-hint">当前阶段展开 · 历史阶段折叠</span>
            )
          )}
        </div>
      </div>

      {groupedStages.length === 0 ? (
        <div className="work-muted-hint">当前尚无记录产物</div>
      ) : (
        <div className="wk-stage-groups">
          {groupedStages.map((group) => {
            const isOpen = Boolean(openStages[group.stageKey]);
            const kindSummary = [
              ...new Set(
                group.items.map((a) => WORK_ARTIFACT_KIND_LABEL[a.kind] || a.kind),
              ),
            ].join(" · ");
            const dotStage =
              group.stageKey === UNLABELED_ARTIFACT_STAGE
                ? "shaping"
                : group.stageKey;

            return (
              <div
                key={group.stageKey}
                className="wk-stage-group"
                data-testid={`work-artifact-stage-group-${group.stageKey}`}
              >
                <button
                  type="button"
                  className={`wk-stage-group-toggle${
                    group.isCurrent ? " is-current" : ""
                  }`}
                  aria-expanded={isOpen}
                  onClick={() =>
                    setOpenStages((prev) => ({
                      ...prev,
                      [group.stageKey]: !prev[group.stageKey],
                    }))
                  }
                  data-testid={`work-artifact-stage-toggle-${group.stageKey}`}
                >
                  <span className="wk-stage-group-left">
                    {isOpen ? (
                      <ChevronDown size={11} aria-hidden="true" />
                    ) : (
                      <ChevronRight size={11} aria-hidden="true" />
                    )}
                    <span
                      className={`wk-st-dot st-${dotStage}`}
                      aria-hidden="true"
                    />
                    <span>
                      {formatArtifactStageGroupLabel(group.stageKey)}
                      {group.isCurrent ? "（当前）" : ""}
                    </span>
                    <span className="wk-tag tnum">{group.items.length}</span>
                  </span>
                  {!isOpen && (
                    <span className="wk-stage-group-summary">{kindSummary}</span>
                  )}
                </button>

                {isOpen && (
                  <div className="wk-art-list">
                    {group.items.map((art) => {
                      const artOpen = expandedArtId === art.id;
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
                          className={`wk-art-item${artOpen ? " is-open" : ""}`}
                          data-testid={`work-stage-artifact-${art.id}`}
                        >
                          <button
                            type="button"
                            className="wk-art-head work-stage-artifact-head"
                            aria-expanded={artOpen}
                            onClick={() => handleToggleArtifact(art.id, art.kind)}
                          >
                            {artOpen ? (
                              <ChevronDown size={11} aria-hidden="true" />
                            ) : (
                              <ChevronRight size={11} aria-hidden="true" />
                            )}
                            <span className="wk-tag">
                              {WORK_ARTIFACT_KIND_LABEL[art.kind]}
                            </span>
                            <span className="wk-art-title">{art.title}</span>
                            {art.originRoleId && (
                              <span
                                className="wk-tag tone-muted"
                                title={art.originRoleId}
                              >
                                {formatWorkRoleLabel(art.originRoleId)}
                              </span>
                            )}
                            {art.createdAt && (
                              <span className="wk-art-time mono tnum">
                                {formatRelativeIso(art.createdAt)}
                              </span>
                            )}
                          </button>

                          {artOpen && (
                            <div className="wk-art-body">
                              {isLoadingArt ? (
                                <div className="work-muted-hint">
                                  正在读取产物内容…
                                </div>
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
                                  resolveImageSrc={resolveImageSrc}
                                />
                              ) : art.l1Summary ? (
                                <p className="work-stage-artifact-fallback">
                                  {art.l1Summary}
                                </p>
                              ) : (
                                <div className="work-muted-hint">
                                  暂无可预览内容
                                </div>
                              )}
                              <div className="wk-art-provenance">
                                <span>
                                  产生阶段：
                                  {formatArtifactStageGroupLabel(art.stageKey)}
                                </span>
                                {art.originRoleId && (
                                  <span>
                                    · 来源：{formatWorkRoleLabel(art.originRoleId)}
                                  </span>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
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
              effectiveCwd && onOpenInspector
                ? () => onOpenInspector()
                : onOpenFile
                  ? (path) => onOpenFile({ rawPath: path })
                  : undefined
            }
          />
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// SHARED COMPONENT 6: WorkSubitemsSection (Real Child Works, Zero Checkboxes)
// ---------------------------------------------------------------------------

export interface WorkSubitemsSectionProps {
  readonly workId: WorkId;
  readonly childrenWorks: readonly WorkRecordDto[];
  readonly onSelectWork?: (workId: WorkId) => void;
  readonly onAddChildWork?: (title: string) => Promise<void>;
  readonly addingChild?: boolean;
}

export function WorkSubitemsSection({
  workId,
  childrenWorks,
  onSelectWork,
  onAddChildWork,
  addingChild = false,
}: WorkSubitemsSectionProps) {
  const doneCount = childrenWorks.filter((c) => c.status === "done").length;
  const allDone = childrenWorks.length > 0 && doneCount === childrenWorks.length;
  const [expanded, setExpanded] = useState(!allDone);
  const [newTitle, setNewTitle] = useState("");

  useEffect(() => {
    setExpanded(!allDone);
  }, [workId, allDone]);

  if (childrenWorks.length === 0 && !onAddChildWork) return null;

  const pct =
    childrenWorks.length > 0
      ? Math.round((doneCount / childrenWorks.length) * 100)
      : 0;

  const handleSubmitNew = async () => {
    const clean = newTitle.trim();
    if (!clean || !onAddChildWork || addingChild) return;
    await onAddChildWork(clean);
    setNewTitle("");
  };

  if (childrenWorks.length > 0 && allDone && !expanded && !onAddChildWork) {
    return (
      <section className="wk-section" data-testid="work-subitems-section">
        <button
          type="button"
          className="wk-subitem-collapsed-row"
          aria-expanded={false}
          onClick={() => setExpanded(true)}
          data-testid="work-subitems-expand-btn"
        >
          <span className="wk-subitem-collapsed-left">
            <span className="wk-acc-ok-mark" aria-hidden="true">
              ✓
            </span>
            <span>
              <strong>子事项</strong> · {doneCount}/{childrenWorks.length}{" "}
              已全部自动完成
            </span>
          </span>
          <span className="wk-sec-hint">展开 ▸</span>
        </button>
      </section>
    );
  }

  return (
    <section
      className="wk-section"
      data-testid="work-subitems-section"
      aria-label="子事项"
    >
      <div className="wk-sec-head">
        <span className="wk-sec-title">
          <span>子事项</span>
          {childrenWorks.length > 0 && (
            <span className={`wk-tag tnum${allDone ? " tone-ok" : ""}`}>
              {doneCount}/{childrenWorks.length}
            </span>
          )}
        </span>
        {childrenWorks.length > 0 && allDone ? (
          <button
            type="button"
            className="work-link-btn"
            onClick={() => setExpanded((v) => !v)}
            data-testid="work-subitems-toggle-btn"
          >
            {expanded ? "收起" : "展开查看 ▸"}
          </button>
        ) : (
          <span className="wk-sec-hint">子卡状态自动汇总</span>
        )}
      </div>

      {childrenWorks.length > 0 && (!allDone || expanded) && (
        <>
          <div className="wk-subitem-progress-bar" aria-hidden="true">
            <div
              className="wk-subitem-progress-fill"
              style={{ width: `${pct}%` }}
            />
          </div>
          <div className="wk-subitem-list">
            {childrenWorks.map((child) => (
              <button
                key={child.id}
                type="button"
                className="wk-subitem-row"
                onClick={() => onSelectWork?.(child.id)}
                data-testid={`work-subitem-row-${child.id}`}
              >
                <WorkStatusMark status={child.status} size={11} decorative />
                <span className="wk-subitem-title">{child.title}</span>
                <span className={`wk-tag tone-status st-${child.status}`}>
                  {WORK_STATUS_LABEL[child.status]}
                </span>
                <ArrowRight size={11} aria-hidden="true" />
              </button>
            ))}
          </div>
        </>
      )}

      {childrenWorks.length > 0 && allDone && !expanded && onAddChildWork && (
        <button
          type="button"
          className="wk-subitem-collapsed-row"
          aria-expanded={false}
          onClick={() => setExpanded(true)}
          data-testid="work-subitems-expand-btn"
        >
          <span className="wk-subitem-collapsed-left">
            <span className="wk-acc-ok-mark" aria-hidden="true">
              ✓
            </span>
            <span>
              {doneCount}/{childrenWorks.length} 个子事项已全部自动完成
            </span>
          </span>
          <span className="wk-sec-hint">展开 ▸</span>
        </button>
      )}

      {onAddChildWork && (
        <div className="bridge-add-subitem-row">
          <input
            type="text"
            className="work-text-input"
            placeholder="添加一条新的子事项…"
            value={newTitle}
            disabled={addingChild}
            onChange={(e) => setNewTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Enter") {
                e.preventDefault();
                void handleSubmitNew();
              }
            }}
            data-testid="work-subitems-add-input"
          />
          <button
            type="button"
            className="work-btn work-btn-sm work-btn-secondary"
            disabled={addingChild || !newTitle.trim()}
            onClick={() => void handleSubmitNew()}
            data-testid="work-subitems-add-btn"
          >
            <Plus size={12} aria-hidden="true" />
            <span>{addingChild ? "添加中…" : "添加子项"}</span>
          </button>
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// SHARED COMPONENT 7: WorkSpecSection (Unified "方案说明")
// ---------------------------------------------------------------------------

export interface WorkSpecSectionProps {
  readonly work: WorkRecordDto;
  readonly fallbackProse?: string;
  readonly allowEdit?: boolean;
  readonly busy?: boolean;
  readonly onSaveSpec?: (nextSpec: string) => Promise<void>;
  readonly onUnlockSpec?: () => Promise<void>;
  readonly onOpenFile?: (target: ParsedFileReference) => void;
  readonly resolveImageSrc?: (src: string) => Promise<string | null>;
}

export function WorkSpecSection({
  work,
  fallbackProse = "",
  allowEdit = false,
  busy = false,
  onSaveSpec,
  onUnlockSpec,
  onOpenFile,
  resolveImageSrc,
}: WorkSpecSectionProps) {
  const [expanded, setExpanded] = useState(work.status === "shaping");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");

  useEffect(() => {
    setExpanded(work.status === "shaping");
    setEditing(false);
  }, [work.id, work.status]);

  const prose = work.livingSpec?.trim() || fallbackProse.trim();
  const locked = isWorkSpecLocked(work);

  if (!prose && !allowEdit) return null;

  if (allowEdit && editing) {
    return (
      <section
        className="wk-section"
        data-testid="work-home-spec-section"
        aria-label="方案说明"
      >
        <div className="wk-sec-head">
          <span className="wk-sec-title">方案说明</span>
          <div className="wk-sec-head-right">
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-secondary"
              disabled={busy}
              onClick={() => setEditing(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-primary"
              disabled={busy}
              onClick={async () => {
                if (!onSaveSpec) return;
                await onSaveSpec(draft);
                setEditing(false);
              }}
              data-testid="work-home-save-spec"
            >
              <Check size={11} aria-hidden="true" />
              <span>{busy ? "保存中…" : "保存并锁定"}</span>
            </button>
          </div>
        </div>
        <textarea
          className="bridge-spec-textarea mono"
          rows={7}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="用 Markdown 写下背景、目标、约束或关键决策…"
          data-testid="work-home-spec-textarea"
        />
        <span className="wk-sec-hint">
          保存后将自动锁定，避免助手在后台意外覆盖你的手写内容
        </span>
      </section>
    );
  }

  return (
    <section
      className="wk-section"
      data-testid="work-home-spec-section"
      aria-label="方案说明"
    >
      <div className="wk-sec-head">
        <span className="wk-sec-title">
          <span>方案说明</span>
          {locked && (
            <span
              className="wk-tag"
              data-testid="work-home-spec-locked"
              title="已锁定你的修改（助手不会自动覆盖）"
            >
              <Lock size={10} aria-hidden="true" />
              <span>人工锁定</span>
            </span>
          )}
        </span>
        <div className="wk-sec-head-right">
          {prose && (
            <button
              type="button"
              className="work-link-btn"
              onClick={() => setExpanded((v) => !v)}
              data-testid="work-spec-toggle-btn"
            >
              {expanded ? "收起" : "展开全文"}
            </button>
          )}
          {allowEdit && locked && onUnlockSpec && (
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-ghost"
              disabled={busy}
              onClick={() => void onUnlockSpec()}
              data-testid="work-home-unlock-spec"
            >
              <Unlock size={11} aria-hidden="true" />
              <span>解除锁定</span>
            </button>
          )}
          {allowEdit && onSaveSpec && (
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-secondary"
              disabled={busy}
              onClick={() => {
                setDraft(work.livingSpec || "");
                setEditing(true);
              }}
              data-testid="work-home-edit-spec"
            >
              <Edit3 size={11} aria-hidden="true" />
              <span>编辑</span>
            </button>
          )}
        </div>
      </div>

      {!prose ? (
        <div className="work-muted-hint">
          还没有填写方案说明，点击右上角「编辑」补充目标与约束。
        </div>
      ) : expanded ? (
        <div className="wk-spec-full" data-testid="work-spec-expanded">
          <MarkdownBody
            content={prose}
            compact
            onOpenFile={onOpenFile}
            resolveImageSrc={resolveImageSrc}
          />
        </div>
      ) : (
        <div className="wk-spec-clamped" data-testid="work-spec-clamped">
          {prose
            .replace(/^#+\s*/gm, "")
            .replace(/^\s*[-*+]\s+/gm, "")
            .replace(/[*_`~]+/g, "")
            .replace(/\n+/g, " ")
            .trim()}
        </div>
      )}
    </section>
  );
}
