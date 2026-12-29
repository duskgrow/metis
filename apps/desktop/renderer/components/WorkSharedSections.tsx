import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Edit3,
  FileDiff,
  FileText,
  GitBranch,
  GitMerge,
  Lock,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Sprout,
  Unlock,
  X,
} from "lucide-react";
import {
  isSpecBriefEnvelope,
  parseWorkArtifactL2Envelope,
  parseWorkAwaitingLandingTrait,
  type SpecBriefL2Envelope,
  type WorkInPlaceDisputedFileDto,
} from "@metis/protocol/work";
import type {
  HostSessionWorkContextMeta,
  WorkContextPreviewDto,
  WorkStageReadyHintDto,
} from "@metis/protocol";
import { useMetisBridge } from "../bridge/context";
import { MetisCheckbox } from "./primitives/index";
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
import { useRegisterOverlay } from "../keyboard/context";
import { DeliverablesCard } from "./DeliverablesCard";
import { MarkdownBody } from "./MarkdownBody";
import {
  PromoteArtifactPopover,
  buildDefaultWorkArtifactPromotePath,
} from "./PromoteArtifactPopover";
import {
  SpecBriefView,
  WorkExpectedOutputsList,
  WorkStructuredBriefCard,
} from "./WorkArtifactBriefCards";
import { WorkStatusMark } from "./WorkStatusMark";
import { isWorkSpecLocked } from "./bridge-view-utils";
import {
  MEDIA_ARTIFACT_PREVIEW_MAX_BYTES,
  WORK_ARTIFACT_KIND_LABEL,
  WORK_MAINLINE_STAGES,
  WORK_STAGE_SHORT_LABEL,
  WORK_STATUS_LABEL,
  buildDefaultInPlaceCommitMessage,
  buildDeliverablesFromSemanticDiff,
  formatRelativeIso,
  formatWorkEdgeSourceLabel,
  formatWorkInPlaceDisputeReason,
  formatWorkRoleLabel,
  isReadOnlyWorkSession,
  isWriteCapableWorkSession,
  resolveDefaultIsolateChecked,
  resolveMainlineStageIndex,
  resolveWorkInPlaceAwaitingState,
  resolveWorkIntegrationConflictInfo,
  type WorkMainlineStage,
  type WorkRoleCatalogItem,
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
  if (status === "shaping" || status === "plan_review") {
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
    status === "plan_review" ||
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
  // Never let an independent `reviewer` audit session hijack the primary work session!
  const preferredTop = preferredSessionId
    ? walkToTopLevelSession(sessionById.get(preferredSessionId), sessionById)
    : null;
  if (preferredTop && !preferredTop.archived && preferredTop.roleId !== "reviewer") {
    return preferredTop;
  }

  // 2. Active session walked to top-level (prefer non-reviewer)
  const activeTop = walkToTopLevelSession(activeSession, sessionById);
  if (activeTop && !activeTop.archived && activeTop.roleId !== "reviewer") {
    return activeTop;
  }

  // 3. Bound sessions — prefer non-archived top-level non-reviewer sessions (orchestrator / running first)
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
      if (s.roleId === "reviewer") return 99;
      if (s.roleId === "orchestrator" && s.status === "running") return 0;
      if (s.roleId === "orchestrator") return 1;
      if (s.status === "approval" || s.status === "question") return 2;
      if (s.status === "running") return 3;
      return 4;
    };
    resolvedBound.sort(
      (a, b) => rank(a) - rank(b) || (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0),
    );
    const best = resolvedBound[0] ?? null;
    if (best && best.roleId !== "reviewer") return best;
    if (preferredTop && !preferredTop.archived) return preferredTop;
    if (activeTop && !activeTop.archived) return activeTop;
    return best;
  }

  if (preferredTop && !preferredTop.archived) return preferredTop;
  if (activeTop && !activeTop.archived) return activeTop;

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
  readonly l2Detail?: Readonly<Record<string, unknown>>;
  readonly sourceRef?: string | null;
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
      l2Detail: art.l2Detail,
      sourceRef: art.sourceRef,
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
// Unified Stage Handoff Options & Primary Action Resolver (§4.3.A)
// ---------------------------------------------------------------------------

export interface WorkHandoffDispatchOptions {
  readonly roleId?: "orchestrator" | "planner" | "explorer";
  readonly isolation?: "in_place" | "isolated";
  readonly createWorktree?: boolean;
  readonly handoffFromSessionId?: string;
  readonly handoffSummary?: string;
  readonly cwd?: string | null;
  readonly openSessionAfterDispatch?: boolean;
}

export type WorkStageActionKind =
  | "handoff_execute"
  | "start_planning"
  | "mark_ready"
  | "transition_active"
  | "enter_session"
  | "submit_review"
  | "retry_execute"
  | "approve"
  | "send_back"
  | "override_block"
  | "resolve_conflict"
  | "reopen"
  | "reawaken"
  | "auditing_status";

export interface ResolvedWorkStageAction {
  readonly kind: WorkStageActionKind;
  readonly label: string;
  readonly targetRoleId?: "orchestrator" | "planner" | "explorer";
  readonly targetStatus?: WorkStatus;
  readonly sessionId?: string;
  readonly highlight?: boolean;
  readonly supportsIsolationToggle?: boolean;
  readonly showConcurrentInPlaceWarning?: boolean;
  readonly secondaryLabel?: string;
  readonly secondaryKind?: WorkStageActionKind;
  readonly secondaryTargetRoleId?: "orchestrator" | "planner" | "explorer";
  readonly secondarySessionId?: string;
  readonly splitOption?: {
    readonly kind: WorkStageActionKind;
    readonly label: string;
    readonly description: string;
    readonly targetStatus?: WorkStatus;
  };
  readonly statusBadge?: {
    readonly label: string;
    readonly tone: "accent" | "warn" | "ok" | "muted";
  };
}

export interface ResolveWorkStagePrimaryActionInput {
  readonly work: WorkRecordDto;
  readonly boundTopLevelSessions?: readonly SessionItem[];
  readonly rolesCatalog?: readonly WorkRoleCatalogItem[];
  readonly isConflict?: boolean;
  readonly supportsIsolatedCheckout?: boolean;
  readonly hasConcurrentInPlaceWritePeer?: boolean;
  readonly surface?: "bar" | "surface";
}

export function isWorkAutoPassed(
  work: Pick<WorkRecordDto, "status" | "traits" | "liveExecution">,
): boolean {
  if (work.status !== "done") return false;
  const traits = work.traits ?? {};
  if (traits.autoPassed === true) return true;
  if (traits.autoPassActor === "system:auto_pass") return true;
  if (traits.doneReason === "independent_review_approved") return true;
  if (
    typeof work.liveExecution?.summary === "string" &&
    work.liveExecution.summary.includes("自动通过")
  ) {
    return true;
  }
  return false;
}

export function readWorkAutoReworkProgress(
  work: Pick<WorkRecordDto, "traits">,
): { readonly count: number; readonly max: number } | null {
  const traits = work.traits ?? {};
  const count =
    typeof traits.autoReworkCount === "number" &&
    Number.isFinite(traits.autoReworkCount)
      ? Math.max(0, Math.trunc(traits.autoReworkCount))
      : 0;
  if (count <= 0) return null;
  const max =
    typeof traits.maxAutoRework === "number" &&
    Number.isFinite(traits.maxAutoRework) &&
    traits.maxAutoRework > 0
      ? Math.trunc(traits.maxAutoRework)
      : 3;
  return { count, max };
}

function isStageReadyHintValidForWorkStatus(
  status: WorkStatus,
  hint: WorkStageReadyHintDto,
): boolean {
  if (
    status === "review" ||
    status === "done" ||
    status === "superseded" ||
    status === "composted"
  ) {
    return false;
  }
  const isShapingReadyCarryover =
    status === "ready" &&
    (hint.fromStage == null || hint.fromStage === "shaping");
  if (hint.fromStage && hint.fromStage !== status && !isShapingReadyCarryover) {
    return false;
  }
  if (
    hint.targetStage &&
    hint.targetStage === status &&
    !isShapingReadyCarryover
  ) {
    return false;
  }
  return true;
}

function readWorkStageReadyHint(
  work: WorkRecordDto,
): WorkStageReadyHintDto | null {
  const direct = (work as WorkRecordDto & { readonly stageReady?: WorkStageReadyHintDto | null })
    .stageReady;
  if (direct && typeof direct === "object" && typeof direct.summary === "string") {
    return isStageReadyHintValidForWorkStatus(work.status, direct)
      ? direct
      : null;
  }
  const traitRaw = work.traits?.lastStageReady;
  if (
    traitRaw &&
    typeof traitRaw === "object" &&
    typeof (traitRaw as Record<string, unknown>).summary === "string"
  ) {
    const candidate = traitRaw as WorkStageReadyHintDto;
    return isStageReadyHintValidForWorkStatus(work.status, candidate)
      ? candidate
      : null;
  }
  return null;
}

/**
 * Single authoritative stage CTA resolver unifying `WorkStageBar`,
 * `WorkInlineDecisionStrip`, `WorkStageDrawer`, and `WorkItemHomeView` (§4.3.A).
 */
export function resolveWorkStagePrimaryAction(
  input: ResolveWorkStagePrimaryActionInput,
): ResolvedWorkStageAction {
  const {
    work,
    boundTopLevelSessions = [],
    rolesCatalog,
    isConflict = false,
    supportsIsolatedCheckout = false,
    hasConcurrentInPlaceWritePeer = false,
    surface = "bar",
  } = input;

  const topSessions = boundTopLevelSessions.filter(
    (s) =>
      !s.archived &&
      s.origin !== "subagent" &&
      s.origin !== "sidecar" &&
      s.roleId !== "reviewer",
  );
  const writeSessions = topSessions.filter((s) =>
    isWriteCapableWorkSession(s, rolesCatalog),
  );
  const readOnlySessions = topSessions.filter((s) =>
    isReadOnlyWorkSession(s, rolesCatalog),
  );
  const primaryWriteSession =
    writeSessions.find((s) => s.roleId === "orchestrator" && s.status === "running") ??
    writeSessions.find((s) => s.roleId === "orchestrator") ??
    writeSessions[0] ??
    null;
  const plannerSession =
    readOnlySessions.find((s) => s.roleId === "planner") ??
    readOnlySessions[0] ??
    null;
  const explorerSession =
    topSessions.find((s) => s.roleId === "explorer") ?? null;
  const primaryAnySession =
    primaryWriteSession ?? plannerSession ?? explorerSession ?? topSessions[0] ?? null;

  const stageReady = readWorkStageReadyHint(work);
  const hasStageReady = Boolean(stageReady);
  const isResearchOnly = work.traits?.researchOnly === true;
  const liveState = work.liveExecution?.state;
  const reworkProgress = readWorkAutoReworkProgress(work);
  const autoReworkBadge = reworkProgress
    ? {
        label: `自动返工 (${reworkProgress.count}/${reworkProgress.max})`,
        tone: "warn" as const,
      }
    : undefined;

  if (isConflict) {
    if (surface === "surface" && primaryAnySession) {
      return {
        kind: "enter_session",
        label: "进入主对话 →",
        sessionId: primaryAnySession.id,
        secondaryKind: "resolve_conflict",
        secondaryLabel: "解决分歧",
      };
    }
    return {
      kind: "resolve_conflict",
      label: "解决分歧",
      highlight: true,
    };
  }

  switch (work.status) {
    case "shaping": {
      const skipToReadyOption = {
        kind: "mark_ready" as const,
        label: "跳过评审直接批准就绪",
        description: "紧急特例：跳过独立规格审查，直接批准进入就绪缓冲池",
        targetStatus: "ready" as const,
      };
      if (topSessions.length === 0) {
        return {
          kind: "start_planning",
          label: "开始立项规划",
          targetRoleId: "planner",
          secondaryKind: "submit_review",
          secondaryLabel: "提交方案评审",
          targetStatus: "plan_review",
          supportsIsolationToggle: supportsIsolatedCheckout,
          showConcurrentInPlaceWarning: hasConcurrentInPlaceWritePeer,
          splitOption: skipToReadyOption,
        };
      }
      if (hasStageReady) {
        return {
          kind: "submit_review",
          label: "提交方案评审 →",
          targetStatus: "plan_review",
          highlight: true,
          supportsIsolationToggle: supportsIsolatedCheckout,
          showConcurrentInPlaceWarning: hasConcurrentInPlaceWritePeer,
          splitOption: skipToReadyOption,
          ...(surface === "surface" && primaryAnySession
            ? {
                secondaryKind: "enter_session" as const,
                secondaryLabel: "查看规划对话",
                secondarySessionId: primaryAnySession.id,
              }
            : {}),
        };
      }
      if (surface === "surface" && primaryAnySession) {
        return {
          kind: "enter_session",
          label: "进入规划对话 →",
          sessionId: primaryAnySession.id,
          secondaryKind: "submit_review",
          secondaryLabel: "提交方案评审",
          targetStatus: "plan_review",
          supportsIsolationToggle: supportsIsolatedCheckout,
          showConcurrentInPlaceWarning: hasConcurrentInPlaceWritePeer,
          splitOption: skipToReadyOption,
        };
      }
      return {
        kind: "submit_review",
        label: "提交方案评审",
        targetStatus: "plan_review",
        supportsIsolationToggle: supportsIsolatedCheckout,
        showConcurrentInPlaceWarning: hasConcurrentInPlaceWritePeer,
        splitOption: skipToReadyOption,
      };
    }

    case "plan_review": {
      const liveState = work.liveExecution?.state;
      const specRound =
        typeof work.traits?.specAutoReworkCount === "number" &&
        Number.isFinite(work.traits.specAutoReworkCount)
          ? work.traits.specAutoReworkCount
          : 0;
      if (liveState === "auditing") {
        return {
          kind: "auditing_status",
          label: "独立 reviewer 正在盲审规格…",
          statusBadge: { label: "盲审规格中…", tone: "accent" },
          ...(work.liveExecution?.sessionId
            ? {
                secondaryKind: "enter_session" as const,
                secondaryLabel: "查看审查实时过程",
                secondarySessionId: work.liveExecution.sessionId,
              }
            : {}),
        };
      }
      if (liveState === "running") {
        const roundTag = specRound > 0 ? ` (${specRound}/2)` : "";
        return {
          kind: "auditing_status",
          label: `规划师正在按审修补规格${roundTag}…`,
          statusBadge: { label: `规格修补中${roundTag}`, tone: "accent" },
          ...(primaryAnySession
            ? {
                secondaryKind: "enter_session" as const,
                secondaryLabel: "查看规划对话",
                secondarySessionId: primaryAnySession.id,
              }
            : {}),
        };
      }
      return {
        kind: "approve",
        label: "批准定稿 · 进入就绪 →",
        targetStatus: "ready",
        highlight: true,
        supportsIsolationToggle: supportsIsolatedCheckout,
        showConcurrentInPlaceWarning: hasConcurrentInPlaceWritePeer,
        secondaryKind: "send_back",
        secondaryLabel: "退回重议",
        statusBadge: { label: "待你批准定稿", tone: "accent" },
      };
    }

    case "ready": {
      if (primaryWriteSession) {
        if (surface === "surface") {
          return {
            kind: "enter_session",
            label: "进入编排对话 →",
            sessionId: primaryWriteSession.id,
            secondaryKind: "transition_active",
            secondaryLabel: "立即优先执行 →",
          };
        }
        return {
          kind: "transition_active",
          label: "立即优先执行 →",
          targetStatus: "active",
        };
      }
      // 0 sessions OR only read-only (planner/explorer) sessions -> never mask handoff CTA!
      return {
        kind: "handoff_execute",
        label: "立即优先执行 →",
        targetRoleId: "orchestrator",
        targetStatus: "active",
        highlight: true,
        supportsIsolationToggle: supportsIsolatedCheckout,
        showConcurrentInPlaceWarning: hasConcurrentInPlaceWritePeer,
        ...(primaryAnySession
          ? {
              secondaryKind: "enter_session" as const,
              secondaryLabel: "查看规划对话",
              secondarySessionId: primaryAnySession.id,
            }
          : {}),
      };
    }

    case "active": {
      const hasEffectiveExecutor =
        Boolean(primaryWriteSession) ||
        (isResearchOnly && Boolean(explorerSession));
      const executorSession =
        primaryWriteSession ?? (isResearchOnly ? explorerSession : null);

      if (!hasEffectiveExecutor && readOnlySessions.length > 0) {
        // Historic empty transition where only a read-only planner/explorer session exists
        return {
          kind: "handoff_execute",
          label: "补建编排执行 →",
          targetRoleId: "orchestrator",
          targetStatus: "active",
          highlight: true,
          supportsIsolationToggle: supportsIsolatedCheckout,
          showConcurrentInPlaceWarning: hasConcurrentInPlaceWritePeer,
          ...(autoReworkBadge ? { statusBadge: autoReworkBadge } : {}),
          ...(surface === "surface"
            ? {
                secondaryKind: "enter_session" as const,
                secondaryLabel: "查看规划对话",
                secondarySessionId: readOnlySessions[0]!.id,
              }
            : {
                secondaryKind: "submit_review" as const,
                secondaryLabel: "提交验收",
              }),
        };
      }

      const isRestartCircuitBroken =
        work.liveExecution?.stopReason === "host_restart_interrupted" &&
        liveState === "awaiting_human";
      const isDrainingParked =
        work.liveExecution?.stopReason === "host_draining_parked";
      const effectiveStatusBadge = isRestartCircuitBroken
        ? { label: "重启熔断待核实", tone: "warn" as const }
        : isDrainingParked
          ? { label: "服务重启已挂起", tone: "accent" as const }
          : autoReworkBadge;

      if (!hasEffectiveExecutor) {
        const isRetry =
          liveState === "failed" ||
          liveState === "stalled" ||
          isRestartCircuitBroken;
        return {
          kind: isRetry ? "retry_execute" : "handoff_execute",
          label: isRestartCircuitBroken
            ? "手动继续"
            : isRetry
              ? "重试执行"
              : "移交编排执行 →",
          targetRoleId: isResearchOnly ? "explorer" : "orchestrator",
          targetStatus: "active",
          supportsIsolationToggle: !isResearchOnly && supportsIsolatedCheckout,
          showConcurrentInPlaceWarning:
            !isResearchOnly && hasConcurrentInPlaceWritePeer,
          ...(effectiveStatusBadge ? { statusBadge: effectiveStatusBadge } : {}),
          secondaryKind: "submit_review",
          secondaryLabel: "提交验收",
        };
      }

      if (surface === "surface" && executorSession) {
        const isRetry =
          liveState === "failed" ||
          liveState === "stalled" ||
          isRestartCircuitBroken;
        return {
          kind: "enter_session",
          label: "进入主对话 →",
          sessionId: executorSession.id,
          ...(effectiveStatusBadge ? { statusBadge: effectiveStatusBadge } : {}),
          ...(isRetry
            ? {
                secondaryKind: "retry_execute" as const,
                secondaryLabel: isRestartCircuitBroken ? "手动继续" : "重试执行",
                secondaryTargetRoleId: (isResearchOnly
                  ? "explorer"
                  : "orchestrator") as "orchestrator" | "explorer",
              }
            : {}),
        };
      }

      if (
        liveState === "failed" ||
        liveState === "stalled" ||
        isRestartCircuitBroken
      ) {
        return {
          kind: "retry_execute",
          label: isRestartCircuitBroken ? "手动继续" : "重试执行",
          targetRoleId: isResearchOnly ? "explorer" : "orchestrator",
          ...(effectiveStatusBadge ? { statusBadge: effectiveStatusBadge } : {}),
          secondaryKind: "submit_review",
          secondaryLabel: "提交验收",
        };
      }

      return {
        kind: "submit_review",
        label: "提交验收",
        targetStatus: "review",
        ...(effectiveStatusBadge ? { statusBadge: effectiveStatusBadge } : {}),
      };
    }

    case "blocked": {
      if (surface === "surface" && primaryAnySession) {
        return {
          kind: "enter_session",
          label: "进入主对话 →",
          sessionId: primaryAnySession.id,
          secondaryKind: "override_block",
          secondaryLabel: "忽略误阻塞",
        };
      }
      return {
        kind: "override_block",
        label: "忽略误阻塞",
      };
    }

    case "review": {
      if (liveState === "integrating") {
        return {
          kind: "auditing_status",
          label: "正在合入主分支…",
          statusBadge: { label: "正在合入主分支…", tone: "accent" },
        };
      }
      if (liveState === "auditing") {
        const auditSessionId =
          work.liveExecution?.sessionId ?? primaryAnySession?.id;
        if (surface === "surface" && auditSessionId) {
          return {
            kind: "enter_session",
            label: "查看审查进度 →",
            sessionId: auditSessionId,
            statusBadge: { label: "独立审查验收中…", tone: "accent" },
          };
        }
        return {
          kind: "auditing_status",
          label: "独立审查验收中…",
          statusBadge: { label: "独立审查验收中…", tone: "accent" },
        };
      }
      const inPlaceAwaiting = resolveWorkInPlaceAwaitingState(work);
      const conflictInfo = resolveWorkIntegrationConflictInfo(work);
      return {
        kind: "approve",
        label: "确认通过",
        ...(inPlaceAwaiting
          ? {
              statusBadge: {
                label:
                  inPlaceAwaiting.autoPassedByReview === true
                    ? "审查已过 · 待确认提交"
                    : "原地改动 · 待确认提交",
                tone: "warn" as const,
              },
            }
          : liveState === "awaiting_landing"
            ? { statusBadge: { label: "待主工作区落盘", tone: "warn" as const } }
            : liveState === "merge_conflict" || conflictInfo
              ? {
                  statusBadge: {
                    label:
                      conflictInfo?.kind === "contract_drift_failed"
                        ? "契约校验未通过"
                        : conflictInfo?.kind === "fast_forward_failed"
                          ? "快进合入受阻"
                          : "合入冲突待处理",
                    tone: "warn" as const,
                  },
                }
              : {}),
        ...(surface === "surface" && primaryAnySession
          ? {
              secondaryKind: "enter_session" as const,
              secondaryLabel: "进入主对话 →",
              secondarySessionId: primaryAnySession.id,
            }
          : {
              secondaryKind: "send_back" as const,
              secondaryLabel: "退回",
            }),
      };
    }

    case "done":
    case "superseded":
    case "composted": {
      const autoPassed = isWorkAutoPassed(work);
      const statusBadge = autoPassed
        ? { label: "独立审查已自动通过", tone: "ok" as const }
        : undefined;
      const isRecurring = work.status === "done" && work.cadence !== "once";
      const terminalActionKind: WorkStageActionKind = isRecurring
        ? "reawaken"
        : "reopen";
      const terminalActionLabel = isRecurring ? "立即唤醒" : "重新打开";

      if (surface === "surface" && primaryAnySession) {
        return {
          kind: "enter_session",
          label: "回看主对话 →",
          sessionId: primaryAnySession.id,
          secondaryKind: terminalActionKind,
          secondaryLabel: terminalActionLabel,
          ...(statusBadge ? { statusBadge } : {}),
        };
      }
      return {
        kind: terminalActionKind,
        label: terminalActionLabel,
        ...(statusBadge ? { statusBadge } : {}),
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Execution Context Injection Capsule & Popover (Embedded in 35px WorkStageBar)
// ---------------------------------------------------------------------------

export interface WorkContextCapsulePresentation {
  readonly tone: "pending" | "synced" | "stale";
  readonly label: string;
  readonly modeSummary: string;
  readonly title: string;
  readonly stageChanged: boolean;
}

const CONTEXT_SECTION_LABELS: Readonly<Record<string, string>> = {
  WORK_HEADER: "事项概览",
  LIVING_SPEC: "方案说明",
  ACCEPTANCE_AND_OUTPUTS: "验收标准",
  ARTIFACTS_L1: "阶段产物指针",
  ARTIFACTS: "阶段产物指针",
  HANDOFF_AND_GRAPH: "交接与阻塞",
  STAGE_DIRECTIVE: "阶段行为指引",
};

function formatByteSizeKb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0.0 KB";
  return `${(bytes / 1024).toFixed(1)} KB`;
}

export function resolveWorkContextCapsulePresentation(
  meta: HostSessionWorkContextMeta | null | undefined,
  work: Pick<WorkRecordDto, "status" | "revision">,
  isDraftSession = false,
): WorkContextCapsulePresentation {
  if (
    isDraftSession ||
    !meta ||
    meta.deliveryMode === "pending_first_turn" ||
    meta.deliveryMode === "unbound" ||
    !meta.injected
  ) {
    return {
      tone: "pending",
      label: "✦ 待首轮注入",
      modeSummary: "首轮待注入",
      title:
        "首轮发送时将以执行上下文注入方案说明、验收标准与产物指针，不占用系统提示词",
      stageChanged: false,
    };
  }

  const effectiveCurrentStage = meta.currentStage ?? work.status;
  const stageChanged = Boolean(
    meta.deliveredStage &&
      effectiveCurrentStage &&
      meta.deliveredStage !== effectiveCurrentStage,
  );
  const currentRev = meta.currentWorkRevision ?? work.revision;
  const revAdvanced =
    meta.injectedRevision > 0 && currentRev > meta.injectedRevision;

  if (
    meta.deliveryMode === "transition_or_delta_queued" ||
    meta.stale === true ||
    stageChanged ||
    revAdvanced
  ) {
    if (stageChanged) {
      return {
        tone: "stale",
        label: "↻ 阶段已变 · 下轮同步",
        modeSummary: "阶段已变 · 下轮同步",
        title: "事项阶段已变化，下一轮发送时将自动注入阶段转移与新阶段行为指引",
        stageChanged: true,
      };
    }
    return {
      tone: "stale",
      label: currentRev > 0 ? `↻ 待下轮同步 v${currentRev}` : "↻ 待下轮同步",
      modeSummary: currentRev > 0 ? `下轮同步 v${currentRev}` : "下轮同步",
      title: "事项内容已更新，下一轮发送时将按增量注入最新变更",
      stageChanged: false,
    };
  }

  return {
    tone: "synced",
    label:
      meta.injectedRevision > 0
        ? `✦ 上下文 v${meta.injectedRevision}`
        : "✦ 上下文已注入",
    modeSummary:
      meta.injectedRevision > 0
        ? `已同步 v${meta.injectedRevision}`
        : "已同步",
    title: "已通过执行上下文同步当前事项状态，无变更轮次零重复开销",
    stageChanged: false,
  };
}

export interface WorkContextCapsuleProps {
  readonly work: WorkRecordDto;
  readonly workContextMeta?: HostSessionWorkContextMeta | null;
  readonly isDraftSession?: boolean;
  readonly contextRoleId?: string | null;
  readonly rolesCatalog?: readonly WorkRoleCatalogItem[];
  readonly onFetchContextPreview?: () => Promise<WorkContextPreviewDto | null>;
}

export function WorkContextCapsule({
  work,
  workContextMeta,
  isDraftSession = false,
  contextRoleId = null,
  rolesCatalog,
  onFetchContextPreview,
}: WorkContextCapsuleProps) {
  const [open, setOpen] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const [loadingRaw, setLoadingRaw] = useState(false);
  const [rawError, setRawError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [previewData, setPreviewData] = useState<WorkContextPreviewDto | null>(
    null,
  );
  const previewCacheRef = useRef<Map<string, WorkContextPreviewDto>>(new Map());
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);

  useRegisterOverlay(open);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const cacheKey = `${work.id}@${work.revision}:${contextRoleId ?? ""}`;

  useEffect(() => {
    setShowRaw(false);
    setRawError(null);
    setPreviewData(previewCacheRef.current.get(cacheKey) ?? null);
  }, [cacheKey]);

  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (wrapRef.current && target && !wrapRef.current.contains(target)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const pres = useMemo(
    () =>
      resolveWorkContextCapsulePresentation(
        workContextMeta,
        work,
        isDraftSession,
      ),
    [isDraftSession, work, workContextMeta],
  );

  const handleToggleRaw = async () => {
    if (showRaw) {
      setShowRaw(false);
      return;
    }
    setShowRaw(true);
    const cached = previewCacheRef.current.get(cacheKey);
    if (cached) {
      setPreviewData(cached);
      setRawError(null);
      return;
    }
    if (!onFetchContextPreview) return;
    setLoadingRaw(true);
    setRawError(null);
    try {
      const fetched = await onFetchContextPreview();
      if (!mountedRef.current) return;
      if (fetched && typeof fetched.text === "string") {
        previewCacheRef.current.set(cacheKey, fetched);
        setPreviewData(fetched);
      } else {
        setRawError("当前主机暂未提供原文预览，已展示结构化注入元数据");
      }
    } catch (err) {
      if (!mountedRef.current) return;
      setRawError(
        err instanceof Error ? err.message : "拉取注入原文失败，请稍后重试",
      );
    } finally {
      if (mountedRef.current) setLoadingRaw(false);
    }
  };

  const handleCopyRaw = async () => {
    const text = previewData?.text;
    if (!text || typeof navigator === "undefined" || !navigator.clipboard) {
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => {
        if (mountedRef.current) setCopied(false);
      }, 1500);
    } catch {
      /* ignore clipboard denial */
    }
  };

  const sections =
    previewData?.sections && previewData.sections.length > 0
      ? previewData.sections
      : workContextMeta?.sections && workContextMeta.sections.length > 0
        ? workContextMeta.sections
        : [
            "WORK_HEADER",
            "LIVING_SPEC",
            "ACCEPTANCE_AND_OUTPUTS",
            "ARTIFACTS_L1",
            "STAGE_DIRECTIVE",
          ];
  const byteLength = previewData?.byteLength ?? workContextMeta?.byteLength ?? 0;
  const maxBytes = previewData?.maxBytes ?? 3600;
  const artifactCount =
    previewData?.artifactCount ?? workContextMeta?.artifactCount ?? 0;
  const blockerCount =
    previewData?.blockerCount ?? workContextMeta?.blockerCount ?? 0;
  const stageLabel = isMainlineStage(work.status)
    ? WORK_STAGE_SHORT_LABEL[work.status]
    : WORK_STATUS_LABEL[work.status];
  const roleLabel = contextRoleId
    ? formatWorkRoleLabel(contextRoleId, rolesCatalog)
    : "";

  const formatSectionChip = (sec: string): string => {
    const base = CONTEXT_SECTION_LABELS[sec] ?? sec;
    if (sec === "ARTIFACTS_L1" || sec === "ARTIFACTS") {
      return `${base} (${artifactCount})`;
    }
    if (sec === "HANDOFF_AND_GRAPH" && blockerCount > 0) {
      return `${base} (${blockerCount})`;
    }
    return base;
  };

  return (
    <div className="wk-ctx-capsule-wrap" ref={wrapRef}>
      <button
        type="button"
        className={`wk-ctx-capsule tone-${pres.tone}${open ? " is-open" : ""}`}
        onClick={() => setOpen((v) => !v)}
        title={pres.title}
        aria-expanded={open}
        aria-haspopup="dialog"
        data-testid="work-context-capsule"
        data-delivery-tone={pres.tone}
      >
        <span>{pres.label}</span>
      </button>

      {open && (
        <div
          className="wk-ctx-popover"
          role="dialog"
          aria-label="执行上下文注入详情"
          data-testid="work-context-popover"
        >
          <div className="wk-ctx-pop-head">
            <div className="wk-ctx-pop-title-row">
              <Sparkles size={12} aria-hidden="true" />
              <span className="wk-ctx-pop-title">
                执行上下文注入（{"<METIS_EXECUTION_CONTEXT>"}）· {pres.modeSummary}
              </span>
            </div>
            <button
              type="button"
              className="work-icon-btn"
              onClick={() => setOpen(false)}
              aria-label="关闭执行上下文详情"
            >
              <X size={12} />
            </button>
          </div>

          <div className="wk-ctx-pop-meta mono tnum">
            <span>阶段：{stageLabel}</span>
            {roleLabel && <span>角色：{roleLabel}</span>}
            <span>
              体积：{formatByteSizeKb(byteLength)} / {formatByteSizeKb(maxBytes)}
            </span>
          </div>

          <div className="wk-ctx-pop-chips" aria-label="包含上下文段落">
            {sections.map((sec) => (
              <span key={sec} className="wk-ctx-pop-chip">
                <Check size={10} aria-hidden="true" />
                <span>{formatSectionChip(sec)}</span>
              </span>
            ))}
          </div>

          <div className="wk-ctx-pop-note">
            经底层传输通道独立注入，与人类输入显式隔离，不占用静态系统提示词。
          </div>

          {onFetchContextPreview && (
            <div className="wk-ctx-pop-raw-wrap">
              <div className="wk-ctx-pop-raw-bar">
                <button
                  type="button"
                  className="work-link-btn wk-ctx-raw-toggle"
                  onClick={() => void handleToggleRaw()}
                  aria-expanded={showRaw}
                  data-testid="work-context-preview-toggle"
                >
                  {showRaw ? "收起注入原文" : "查看实际注入原文"}
                </button>
                {showRaw && previewData?.text && (
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-ghost"
                    onClick={() => void handleCopyRaw()}
                    data-testid="work-context-preview-copy"
                  >
                    <Copy size={11} aria-hidden="true" />
                    <span>{copied ? "已复制" : "复制原文"}</span>
                  </button>
                )}
              </div>

              {showRaw && (
                <div className="wk-ctx-pop-raw-box">
                  {loadingRaw ? (
                    <div className="work-muted-hint">正在生成注入原文预览…</div>
                  ) : rawError ? (
                    <div className="work-muted-hint">{rawError}</div>
                  ) : previewData?.text ? (
                    <pre
                      className="wk-ctx-pop-raw-pre mono"
                      data-testid="work-context-preview-raw"
                    >
                      {previewData.text}
                    </pre>
                  ) : (
                    <div className="work-muted-hint">暂无可预览原文</div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// SHARED COMPONENT 1: WorkStageBar (Calm 5-step progress + signal chip + actions)
// ---------------------------------------------------------------------------

export interface WorkApproveUiOptions {
  readonly isolation?: "auto" | "isolated" | "in_place";
  readonly cwd?: string;
}

export interface WorkStageBarProps {
  readonly work: WorkRecordDto;
  readonly variant: "thread" | "drawer" | "page";
  readonly acceptanceChecks?: readonly WorkAcceptanceCheckDto[];
  readonly childrenWorks?: readonly WorkRecordDto[];
  readonly artifactCount?: number;
  readonly runsCount?: number;
  readonly busy?: boolean;
  readonly isDraftSession?: boolean;
  readonly workContextMeta?: HostSessionWorkContextMeta | null;
  readonly contextNodeId?: string | null;
  readonly contextRoleId?: string | null;
  readonly onFetchContextPreview?: () => Promise<WorkContextPreviewDto | null>;
  readonly boundTopLevelSessions?: readonly SessionItem[];
  readonly rolesCatalog?: readonly WorkRoleCatalogItem[];
  readonly supportsIsolatedCheckout?: boolean;
  readonly hasConcurrentInPlaceWritePeer?: boolean;
  readonly workDockOpen?: boolean;
  readonly onOpenWorkDock?: () => void;
  readonly onApprove?: (opts?: WorkApproveUiOptions) => void;
  readonly onOpenSendBack?: (mode: "active" | "shaping") => void;
  readonly onTransition?: (nextStatus: WorkStatus) => void;
  readonly onDispatch?: () => void;
  readonly onHandoffDispatch?: (
    opts?: WorkHandoffDispatchOptions,
  ) => void | Promise<void>;
  readonly onEnterSession?: (sessionId: string) => void;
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
  isDraftSession = false,
  workContextMeta = null,
  contextRoleId = null,
  onFetchContextPreview,
  boundTopLevelSessions = [],
  rolesCatalog,
  supportsIsolatedCheckout = false,
  hasConcurrentInPlaceWritePeer = false,
  workDockOpen = false,
  onOpenWorkDock,
  onApprove,
  onOpenSendBack,
  onTransition,
  onDispatch,
  onHandoffDispatch,
  onEnterSession,
  onOverrideBlock,
  onReopen,
}: WorkStageBarProps) {
  const [sendBackMenuOpen, setSendBackMenuOpen] = useState(false);
  const [handoffMenuOpen, setHandoffMenuOpen] = useState(false);
  const [auditingMenuOpen, setAuditingMenuOpen] = useState(false);
  const [isolateChecked, setIsolateChecked] = useState(() =>
    resolveDefaultIsolateChecked(work, supportsIsolatedCheckout),
  );
  const menuWrapRef = useRef<HTMLDivElement | null>(null);
  const handoffMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const auditingMenuWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setSendBackMenuOpen(false);
    setHandoffMenuOpen(false);
    setAuditingMenuOpen(false);
    setIsolateChecked(
      resolveDefaultIsolateChecked(work, supportsIsolatedCheckout),
    );
  }, [work.id, work.status, work.traits?.preferredIsolation, supportsIsolatedCheckout]);

  const anyMenuOpen = sendBackMenuOpen || handoffMenuOpen || auditingMenuOpen;

  useEffect(() => {
    if (!anyMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (
        sendBackMenuOpen &&
        menuWrapRef.current &&
        target &&
        !menuWrapRef.current.contains(target)
      ) {
        setSendBackMenuOpen(false);
      }
      if (
        handoffMenuOpen &&
        handoffMenuWrapRef.current &&
        target &&
        !handoffMenuWrapRef.current.contains(target)
      ) {
        setHandoffMenuOpen(false);
      }
      if (
        auditingMenuOpen &&
        auditingMenuWrapRef.current &&
        target &&
        !auditingMenuWrapRef.current.contains(target)
      ) {
        setAuditingMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setSendBackMenuOpen(false);
      setHandoffMenuOpen(false);
      setAuditingMenuOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [anyMenuOpen, auditingMenuOpen, handoffMenuOpen, sendBackMenuOpen]);

  const effectiveStage = resolveEffectiveMainlineStage(work, runsCount);
  const currentIdx = resolveMainlineStageIndex(effectiveStage);
  const normalizedChecks = useMemo(
    () => normalizeAcceptanceChecks(work, acceptanceChecks),
    [acceptanceChecks, work],
  );
  const stageReadyHint = useMemo(() => readWorkStageReadyHint(work), [work]);
  const reworkProgress = useMemo(() => readWorkAutoReworkProgress(work), [work]);
  const autoPassed = useMemo(() => isWorkAutoPassed(work), [work]);
  const isInPlaceCommitAwaiting = useMemo(
    () =>
      parseWorkAwaitingLandingTrait(work.traits?.awaitingLanding)?.mode ===
      "in_place_commit",
    [work.traits?.awaitingLanding],
  );

  const resolvedAction = useMemo(
    () =>
      resolveWorkStagePrimaryAction({
        work,
        boundTopLevelSessions,
        rolesCatalog,
        supportsIsolatedCheckout,
        hasConcurrentInPlaceWritePeer,
        surface: "bar",
      }),
    [
      boundTopLevelSessions,
      hasConcurrentInPlaceWritePeer,
      rolesCatalog,
      supportsIsolatedCheckout,
      work,
    ],
  );

  const triggerHandoff = (
    roleId: "orchestrator" | "planner" | "explorer" = "orchestrator",
  ) => {
    const includeExplicitIsolation =
      roleId === "orchestrator" && supportsIsolatedCheckout;
    const useIsolated = includeExplicitIsolation && isolateChecked;
    const opts: WorkHandoffDispatchOptions = {
      roleId,
      ...(includeExplicitIsolation
        ? {
            isolation: useIsolated ? "isolated" : "in_place",
            createWorktree: useIsolated,
          }
        : {}),
      ...(stageReadyHint?.sessionId
        ? { handoffFromSessionId: stageReadyHint.sessionId }
        : {}),
      ...(stageReadyHint?.summary
        ? { handoffSummary: stageReadyHint.summary }
        : {}),
      openSessionAfterDispatch: true,
    };
    if (onHandoffDispatch) {
      void onHandoffDispatch(opts);
    } else if (onDispatch) {
      onDispatch();
    } else if (onTransition && roleId === "orchestrator") {
      onTransition("active");
    }
  };

  const signalSummary = useMemo(() => {
    if (work.status === "review") {
      if (work.liveExecution?.state === "auditing") {
        return "独立审查验收中…";
      }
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
      if (reworkProgress) {
        return `自动返工 (${reworkProgress.count}/${reworkProgress.max})`;
      }
      if (childrenWorks.length > 0) {
        const doneSub = childrenWorks.filter((c) => c.status === "done").length;
        return `子事项 ${doneSub}/${childrenWorks.length} · 推进中`;
      }
      return work.liveExecution?.state === "running" ? "执行推进中" : "执行中";
    }
    if (work.status === "plan_review") {
      if (work.liveExecution?.state === "auditing") {
        return "独立 reviewer 正在盲审规格…";
      }
      if (work.liveExecution?.state === "running") {
        const specRound =
          typeof work.traits?.specAutoReworkCount === "number" &&
          Number.isFinite(work.traits.specAutoReworkCount)
            ? work.traits.specAutoReworkCount
            : 0;
        return specRound > 0
          ? `规划师正在按审修补规格 (${specRound}/2)…`
          : "规划师正在修补规格…";
      }
      return "方案评审待定稿 · 待你批准入列";
    }
    if (work.status === "ready") {
      if (work.liveExecution?.state === "waiting_human") {
        return "待绑定目标工作区";
      }
      if (work.autonomy === "off") {
        return "已就绪 · 纯手动模式";
      }
      return "已批准入列 · 等待空闲槽自动拉起";
    }
    if (work.status === "shaping") {
      if (stageReadyHint) {
        return "方案已定稿 · 可提交方案评审";
      }
      return work.liveExecution?.state === "discussing"
        ? "立项规划中"
        : "立项中 · 待对齐方案";
    }
    if (work.status === "done") {
      if (autoPassed) {
        return artifactCount > 0
          ? `独立审查已自动通过 · ${artifactCount} 份留痕`
          : "独立审查已自动通过";
      }
      return artifactCount > 0 ? `已归档 · ${artifactCount} 份留痕` : "已完成归档";
    }
    return WORK_STATUS_LABEL[work.status];
  }, [
    artifactCount,
    autoPassed,
    childrenWorks,
    normalizedChecks,
    reworkProgress,
    stageReadyHint,
    work.liveExecution?.state,
    work.status,
  ]);

  const showActions = !isDraftSession && (variant === "thread" || variant === "page");
  const canHandoff = Boolean(onHandoffDispatch || onDispatch || onTransition);

  return (
    <div
      className={`wk-stage-bar variant-${variant}${isDraftSession ? " is-draft" : ""}`}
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

        {variant === "thread" && (
          <WorkContextCapsule
            work={work}
            workContextMeta={workContextMeta}
            isDraftSession={isDraftSession}
            contextRoleId={contextRoleId}
            rolesCatalog={rolesCatalog}
            onFetchContextPreview={onFetchContextPreview}
          />
        )}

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
          {resolvedAction.statusBadge &&
            (work.status !== "review" ||
              work.liveExecution?.state !== "auditing") &&
            work.status !== "plan_review" && (
              <span
                className={`wk-tag tone-${resolvedAction.statusBadge.tone}`}
                data-testid={`work-stage-bar-badge-${variant}`}
              >
                {resolvedAction.statusBadge.label}
              </span>
            )}

          {work.status === "review" &&
            (work.liveExecution?.state === "auditing" ? (
              <>
                <span
                  className="wk-tag tone-accent wk-auditing-badge"
                  data-testid={`work-stage-bar-auditing-${variant}`}
                >
                  独立审查验收中…
                </span>
                {(onApprove || onOpenSendBack) && (
                  <div className="wk-split-menu-wrap" ref={auditingMenuWrapRef}>
                    <button
                      type="button"
                      className="work-btn work-btn-xs work-btn-secondary"
                      disabled={busy}
                      aria-expanded={auditingMenuOpen}
                      aria-haspopup="menu"
                      onClick={() => setAuditingMenuOpen((v) => !v)}
                      data-testid={`work-stage-bar-auditing-override-${variant}`}
                    >
                      <span>人工提前拍板</span>
                      <ChevronDown size={11} aria-hidden="true" />
                    </button>
                    {auditingMenuOpen && (
                      <div
                        className="wk-split-menu-pop work-split-menu-pop"
                        role="menu"
                      >
                        {onApprove && (
                          <button
                            type="button"
                            role="menuitem"
                            className="wk-split-menu-item"
                            onClick={() => {
                              setAuditingMenuOpen(false);
                              onApprove();
                            }}
                            data-testid={`work-stage-bar-approve-${variant}`}
                          >
                            <strong>
                              <span className="wk-st-dot st-done" aria-hidden="true" />
                              <span>直接确认通过</span>
                            </strong>
                            <span>跳过等待自动审查，直接验收归档</span>
                          </button>
                        )}
                        {onOpenSendBack && (
                          <>
                            <button
                              type="button"
                              role="menuitem"
                              className="wk-split-menu-item"
                              onClick={() => {
                                setAuditingMenuOpen(false);
                                onOpenSendBack("active");
                              }}
                            >
                              <strong>
                                <span className="wk-st-dot st-active" aria-hidden="true" />
                                <span>退回修改 → 执行</span>
                              </strong>
                              <span>立即退回任务编排继续修改</span>
                            </button>
                            <button
                              type="button"
                              role="menuitem"
                              className="wk-split-menu-item"
                              onClick={() => {
                                setAuditingMenuOpen(false);
                                onOpenSendBack("shaping");
                              }}
                            >
                              <strong>
                                <span className="wk-st-dot st-shaping" aria-hidden="true" />
                                <span>重议方案 → 立项</span>
                              </strong>
                              <span>回到立项重新调整方案设计</span>
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </>
            ) : (
              <>
                {isInPlaceCommitAwaiting ? (
                  variant === "thread" &&
                  onOpenWorkDock && (
                    <button
                      type="button"
                      className="work-btn work-btn-xs work-btn-primary"
                      disabled={busy}
                      onClick={onOpenWorkDock}
                      data-testid="work-stage-bar-open-inplace-dock"
                    >
                      <Check size={11} aria-hidden="true" />
                      <span>去确认提交</span>
                    </button>
                  )
                ) : (
                  onApprove && (
                    <button
                      type="button"
                      className="work-btn work-btn-xs work-btn-primary"
                      disabled={busy}
                      onClick={() => onApprove()}
                      data-testid={`work-stage-bar-approve-${variant}`}
                    >
                      <Check size={11} aria-hidden="true" />
                      <span>确认通过</span>
                    </button>
                  )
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
            ))}

          {work.status === "plan_review" && (
            work.liveExecution?.state === "auditing" ? (
              <>
                <span
                  className="wk-tag tone-accent wk-auditing-badge"
                  data-testid={`work-stage-bar-plan-auditing-${variant}`}
                >
                  独立 reviewer 正在盲审规格…
                </span>
                {work.liveExecution.sessionId && onEnterSession && (
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-secondary"
                    onClick={() => onEnterSession(work.liveExecution!.sessionId!)}
                    data-testid={`work-stage-bar-open-spec-audit-${variant}`}
                  >
                    <span>查看审查实时过程</span>
                  </button>
                )}
              </>
            ) : work.liveExecution?.state === "running" ? (
              <>
                <span
                  className="wk-tag tone-accent wk-auditing-badge"
                  data-testid={`work-stage-bar-plan-polishing-${variant}`}
                >
                  {resolvedAction.label}
                </span>
                {resolvedAction.secondarySessionId && onEnterSession && (
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-secondary"
                    onClick={() => onEnterSession(resolvedAction.secondarySessionId!)}
                  >
                    <span>查看规划对话</span>
                  </button>
                )}
              </>
            ) : (
              <>
                {supportsIsolatedCheckout && (
                  <label
                    className={`wk-inline-iso-chip${isolateChecked ? " is-checked" : ""}${
                      hasConcurrentInPlaceWritePeer ? " is-recommended" : ""
                    }`}
                    title="批准入列后默认在全新隔离 Git Worktree 分支执行"
                    data-testid={`work-stage-bar-isolation-toggle-${variant}`}
                  >
                    <MetisCheckbox
                      checked={isolateChecked}
                      onChange={(checked) => setIsolateChecked(checked)}
                      ariaLabel="新建隔离分支"
                    />
                    <GitBranch size={10} aria-hidden="true" />
                    <span>隔离分支</span>
                  </label>
                )}
                {onApprove && (
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-primary is-highlighted"
                    disabled={busy}
                    onClick={() =>
                      onApprove(
                        supportsIsolatedCheckout
                          ? { isolation: isolateChecked ? "isolated" : "in_place" }
                          : undefined,
                      )
                    }
                    data-testid={`work-stage-bar-approve-plan-${variant}`}
                  >
                    <Check size={11} aria-hidden="true" />
                    <span>批准定稿 · 进入就绪 →</span>
                  </button>
                )}
                {onOpenSendBack && (
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-secondary"
                    disabled={busy}
                    onClick={() => onOpenSendBack("shaping")}
                    data-testid={`work-stage-bar-plan-sendback-${variant}`}
                  >
                    <span>退回重议</span>
                  </button>
                )}
              </>
            )
          )}

          {work.status === "shaping" && canHandoff && (
            <>
              {resolvedAction.kind === "start_planning" &&
              (onHandoffDispatch || onDispatch) ? (
                <>
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-primary"
                    disabled={busy}
                    onClick={() => triggerHandoff("planner")}
                    data-testid={`work-stage-bar-plan-${variant}`}
                  >
                    <span>开始立项规划</span>
                  </button>
                  {onTransition && (
                    <button
                      type="button"
                      className="work-btn work-btn-xs work-btn-secondary"
                      disabled={busy}
                      onClick={() => onTransition("plan_review")}
                      data-testid={`work-stage-bar-advance-${variant}`}
                    >
                      <span>提交方案评审</span>
                    </button>
                  )}
                </>
              ) : (
                <div className="wk-split-btn-group" ref={handoffMenuWrapRef}>
                  <button
                    type="button"
                    className={`work-btn work-btn-xs work-btn-primary wk-split-main${
                      resolvedAction.highlight ? " is-highlighted" : ""
                    }`}
                    disabled={busy}
                    onClick={() => {
                      if (onTransition) {
                        onTransition("plan_review");
                      } else {
                        triggerHandoff("orchestrator");
                      }
                    }}
                    data-testid={`work-stage-bar-advance-${variant}`}
                  >
                    <span>{resolvedAction.label}</span>
                  </button>
                  {(onTransition || onHandoffDispatch || supportsIsolatedCheckout) && (
                    <>
                      <button
                        type="button"
                        className="work-btn work-btn-xs work-btn-primary wk-split-caret"
                        disabled={busy}
                        aria-label="更多交接选项"
                        aria-expanded={handoffMenuOpen}
                        aria-haspopup="menu"
                        onClick={() => setHandoffMenuOpen((v) => !v)}
                        data-testid={`work-stage-bar-handoff-caret-${variant}`}
                      >
                        <ChevronDown size={11} aria-hidden="true" />
                      </button>
                      {handoffMenuOpen && (
                        <div
                          className="wk-split-menu-pop work-split-menu-pop"
                          role="menu"
                          data-testid={`work-stage-bar-handoff-menu-${variant}`}
                        >
                          {supportsIsolatedCheckout && (
                            <label
                              className="wk-handoff-iso-row"
                              data-testid={`work-stage-bar-isolation-toggle-${variant}`}
                            >
                              <MetisCheckbox
                                checked={isolateChecked}
                                onChange={(checked) => setIsolateChecked(checked)}
                                ariaLabel="新建隔离分支"
                              />
                              <span className="wk-handoff-iso-copy">
                                <strong>
                                  <GitBranch size={11} aria-hidden="true" />
                                  <span>新建隔离分支 (Worktree)</span>
                                </strong>
                                <span>
                                  {hasConcurrentInPlaceWritePeer
                                    ? "同仓有运行中写任务，建议在独立 Worktree 执行"
                                    : "默认新建独立 Git Worktree 隔离改动，不污染主仓工作树"}
                                </span>
                              </span>
                            </label>
                          )}
                          {onApprove && (
                            <button
                              type="button"
                              role="menuitem"
                              className="wk-split-menu-item"
                              onClick={() => {
                                setHandoffMenuOpen(false);
                                onApprove(
                                  supportsIsolatedCheckout
                                    ? {
                                        isolation: isolateChecked
                                          ? "isolated"
                                          : "in_place",
                                      }
                                    : undefined,
                                );
                              }}
                              data-testid={`work-stage-bar-mark-ready-${variant}`}
                            >
                              <strong>
                                <span className="wk-st-dot st-ready" aria-hidden="true" />
                                <span>跳过评审直接批准就绪</span>
                              </strong>
                              <span>紧急特例：直接批准进入就绪缓冲池排队执行</span>
                            </button>
                          )}
                          {onHandoffDispatch && (
                            <button
                              type="button"
                              role="menuitem"
                              className="wk-split-menu-item"
                              onClick={() => {
                                setHandoffMenuOpen(false);
                                triggerHandoff("orchestrator");
                              }}
                              data-testid={`work-stage-bar-direct-execute-${variant}`}
                            >
                              <strong>
                                <span className="wk-st-dot st-active" aria-hidden="true" />
                                <span>跳过评审直接执行</span>
                              </strong>
                              <span>立即派发任务编排执行</span>
                            </button>
                          )}
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </>
          )}

          {work.status === "ready" && canHandoff && (
            <>
              {resolvedAction.kind === "handoff_execute" &&
                supportsIsolatedCheckout && (
                  <label
                    className={`wk-inline-iso-chip${isolateChecked ? " is-checked" : ""}${
                      hasConcurrentInPlaceWritePeer ? " is-recommended" : ""
                    }`}
                    title={
                      hasConcurrentInPlaceWritePeer
                        ? "同仓已有运行中的写任务，建议开启隔离分支"
                        : "在独立 Git Worktree 中执行，不干扰当前工作树"
                    }
                    data-testid={`work-stage-bar-isolation-toggle-${variant}`}
                  >
                    <MetisCheckbox
                      checked={isolateChecked}
                      onChange={(checked) => setIsolateChecked(checked)}
                      ariaLabel="隔离分支"
                    />
                    <GitBranch size={10} aria-hidden="true" />
                    <span>隔离分支</span>
                  </label>
                )}
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-primary"
                disabled={busy}
                onClick={() => {
                  if (resolvedAction.kind === "transition_active") {
                    onTransition?.("active");
                  } else {
                    triggerHandoff("orchestrator");
                  }
                }}
                data-testid={`work-stage-bar-dispatch-${variant}`}
              >
                <Play size={11} aria-hidden="true" />
                <span>{resolvedAction.label}</span>
              </button>
            </>
          )}

          {work.status === "active" && (
            <>
              {(resolvedAction.kind === "handoff_execute" ||
                resolvedAction.kind === "retry_execute") &&
                (onHandoffDispatch || onDispatch) && (
                  <>
                    {resolvedAction.supportsIsolationToggle && (
                      <label
                        className={`wk-inline-iso-chip${isolateChecked ? " is-checked" : ""}${
                          hasConcurrentInPlaceWritePeer ? " is-recommended" : ""
                        }`}
                        title={
                          hasConcurrentInPlaceWritePeer
                            ? "同仓已有运行中的写任务，建议开启隔离分支"
                            : "在独立 Git Worktree 中执行"
                        }
                        data-testid={`work-stage-bar-isolation-toggle-${variant}`}
                      >
                        <MetisCheckbox
                          checked={isolateChecked}
                          onChange={(checked) => setIsolateChecked(checked)}
                          ariaLabel="隔离分支"
                        />
                        <GitBranch size={10} aria-hidden="true" />
                        <span>隔离分支</span>
                      </label>
                    )}
                    <button
                      type="button"
                      className="work-btn work-btn-xs work-btn-primary"
                      disabled={busy}
                      onClick={() =>
                        triggerHandoff(resolvedAction.targetRoleId ?? "orchestrator")
                      }
                      data-testid={`work-stage-bar-dispatch-${variant}`}
                    >
                      {resolvedAction.kind === "retry_execute" ? (
                        <RefreshCw size={11} aria-hidden="true" />
                      ) : (
                        <Play size={11} aria-hidden="true" />
                      )}
                      <span>{resolvedAction.label}</span>
                    </button>
                  </>
                )}
              {onTransition && (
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
              {resolvedAction.secondaryKind === "enter_session" &&
                resolvedAction.secondarySessionId &&
                onEnterSession && (
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-ghost"
                    onClick={() => onEnterSession(resolvedAction.secondarySessionId!)}
                  >
                    <span>{resolvedAction.secondaryLabel}</span>
                  </button>
                )}
            </>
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
                <span>{resolvedAction.label}</span>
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
  readonly boundTopLevelSessions?: readonly SessionItem[];
  readonly rolesCatalog?: readonly WorkRoleCatalogItem[];
  readonly supportsIsolatedCheckout?: boolean;
  readonly hasConcurrentInPlaceWritePeer?: boolean;
  readonly showActions?: boolean;
  readonly busy?: boolean;
  readonly fsrsMeta?: string;
  readonly lifeMeta?: string;
  readonly onApprove?: (opts?: WorkApproveUiOptions) => void;
  readonly onOpenSendBack?: (mode: "active" | "shaping") => void;
  readonly onTransition?: (nextStatus: WorkStatus) => void;
  readonly onHandoffDispatch?: (
    opts?: WorkHandoffDispatchOptions,
  ) => void | Promise<void>;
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
  boundTopLevelSessions = [],
  rolesCatalog,
  supportsIsolatedCheckout = false,
  hasConcurrentInPlaceWritePeer = false,
  showActions = true,
  busy = false,
  fsrsMeta = "",
  lifeMeta = "",
  onApprove,
  onOpenSendBack,
  onTransition,
  onHandoffDispatch,
  onOverrideBlock,
  onSelectWork,
  onSelectSession,
  onReawaken,
  onOpenInherit,
  onResolveConflict,
}: WorkInlineDecisionStripProps) {
  const [sendBackMenuOpen, setSendBackMenuOpen] = useState(false);
  const [isolateChecked, setIsolateChecked] = useState(() =>
    resolveDefaultIsolateChecked(work, supportsIsolatedCheckout),
  );
  const menuWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setSendBackMenuOpen(false);
    setIsolateChecked(
      resolveDefaultIsolateChecked(work, supportsIsolatedCheckout),
    );
  }, [work.id, work.status, work.traits?.preferredIsolation, supportsIsolatedCheckout]);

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
    const isAuditing = work.liveExecution?.state === "auditing";
    if (isAuditing) {
      strips.push(
        <div
          key="review-auditing"
          className="wk-inline-decision-strip st-review"
          data-testid="work-inline-decision-auditing"
        >
          <div className="wk-inline-decision-text">
            <span className="wk-inline-decision-title">独立审查验收中…</span>
            <span className="wk-inline-decision-sub">
              {work.liveExecution?.summary ||
                "程序已自动拉起独立对抗审查顾问核查验收标准与变更证据，达标后将自动通过"}
            </span>
          </div>
          {showActions && (onApprove || onOpenSendBack) && (
            <div className="wk-inline-decision-btns">
              {onApprove && (
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-secondary"
                  disabled={busy}
                  onClick={() => onApprove()}
                  data-testid="work-decision-approve"
                >
                  <Check size={11} aria-hidden="true" />
                  <span>人工提前通过</span>
                </button>
              )}
              {onOpenSendBack && (
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-ghost"
                  disabled={busy}
                  onClick={() => onOpenSendBack("active")}
                  data-testid="work-decision-sendback-trigger"
                >
                  <span>退回修改</span>
                </button>
              )}
            </div>
          )}
        </div>,
      );
    } else {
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
                  onClick={() => onApprove()}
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
    }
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
  } else if (work.status === "plan_review") {
    const liveState = work.liveExecution?.state;
    const specRound =
      typeof work.traits?.specAutoReworkCount === "number" &&
      Number.isFinite(work.traits.specAutoReworkCount)
        ? work.traits.specAutoReworkCount
        : 0;
    const isAuditingSpec = liveState === "auditing";
    const isPolishingSpec = liveState === "running";
    strips.push(
      <div
        key="plan_review"
        className="wk-inline-decision-strip st-plan_review"
        data-testid="work-inline-decision-plan-review"
      >
        <div className="wk-inline-decision-text">
          <span className="wk-inline-decision-title">
            {isAuditingSpec
              ? "独立 reviewer 正在盲审规格…"
              : isPolishingSpec
                ? `规划师正在按审修补规格${specRound > 0 ? ` (${specRound}/2)` : ""}…`
                : "方案评审待定稿 · 等待你批准进入就绪"}
          </span>
          <span className="wk-inline-decision-sub">
            {work.liveExecution?.summary ||
              card?.l1.deltaLine ||
              "请并排核对下方方案说明与独立审查报告，批准后将自动进入就绪缓冲池"}
          </span>
        </div>
        {showActions && (
          <div className="wk-inline-decision-btns">
            {isAuditingSpec ? (
              work.liveExecution?.sessionId &&
              onSelectSession && (
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-secondary"
                  onClick={() => onSelectSession(work.liveExecution!.sessionId!)}
                  data-testid="work-decision-open-spec-audit"
                >
                  <span>查看审查实时过程 →</span>
                </button>
              )
            ) : isPolishingSpec ? (
              work.liveExecution?.sessionId &&
              onSelectSession && (
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-secondary"
                  onClick={() => onSelectSession(work.liveExecution!.sessionId!)}
                >
                  <span>查看规划对话 →</span>
                </button>
              )
            ) : (
              <>
                {supportsIsolatedCheckout && (
                  <label
                    className={`wk-inline-iso-chip${isolateChecked ? " is-checked" : ""}${
                      hasConcurrentInPlaceWritePeer ? " is-recommended" : ""
                    }`}
                    title="批准入列后默认新建独立 Git Worktree 分支执行"
                    data-testid="work-decision-plan-review-isolation"
                  >
                    <MetisCheckbox
                      checked={isolateChecked}
                      onChange={(checked) => setIsolateChecked(checked)}
                      ariaLabel="新建隔离分支"
                    />
                    <GitBranch size={10} aria-hidden="true" />
                    <span>隔离分支</span>
                  </label>
                )}
                {onApprove && (
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-primary"
                    disabled={busy}
                    onClick={() =>
                      onApprove(
                        supportsIsolatedCheckout
                          ? { isolation: isolateChecked ? "isolated" : "in_place" }
                          : undefined,
                      )
                    }
                    data-testid="work-decision-approve-plan"
                  >
                    <Check size={11} aria-hidden="true" />
                    <span>批准定稿 · 进入就绪 →</span>
                  </button>
                )}
                {onOpenSendBack && (
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-secondary"
                    disabled={busy}
                    onClick={() => onOpenSendBack("shaping")}
                    data-testid="work-decision-plan-sendback"
                  >
                    <span>退回重议</span>
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </div>,
    );
  } else if (work.status === "ready") {
    const stageReadyHint = readWorkStageReadyHint(work);
    const resolvedReady = resolveWorkStagePrimaryAction({
      work,
      boundTopLevelSessions,
      rolesCatalog,
      supportsIsolatedCheckout,
      hasConcurrentInPlaceWritePeer,
      surface: "bar",
    });
    const useIso = supportsIsolatedCheckout && isolateChecked;
    const isWaitingMount = work.liveExecution?.state === "waiting_human";
    strips.push(
      <div
        key="ready"
        className="wk-inline-decision-strip st-ready"
        data-testid="work-inline-decision-ready"
      >
        <div className="wk-inline-decision-text">
          <span className="wk-inline-decision-title">
            {isWaitingMount
              ? "已批准入列 · 待绑定目标工作区"
              : work.autonomy === "off"
                ? "已就绪 · 纯手动模式待派发"
                : "已批准入列 · 等待空闲并发槽自动拉起"}
          </span>
          <span className="wk-inline-decision-sub">
            {work.liveExecution?.summary ||
              stageReadyHint?.summary ||
              "方案已定稿入列，空闲并发槽与前置依赖满足后将默认新建隔离 Worktree 自动执行"}
          </span>
        </div>
        {showActions && (onHandoffDispatch || onTransition) && (
          <div className="wk-inline-decision-btns">
            {resolvedReady.kind === "handoff_execute" &&
              supportsIsolatedCheckout && (
                <label
                  className={`wk-inline-iso-chip${isolateChecked ? " is-checked" : ""}${
                    hasConcurrentInPlaceWritePeer ? " is-recommended" : ""
                  }`}
                  title={
                    hasConcurrentInPlaceWritePeer
                      ? "同仓已有运行中的写任务，建议开启隔离分支"
                      : "在独立 Git Worktree 中执行"
                  }
                  data-testid="work-decision-ready-isolation"
                >
                  <MetisCheckbox
                    checked={isolateChecked}
                    onChange={(checked) => setIsolateChecked(checked)}
                    ariaLabel="隔离分支"
                  />
                  <GitBranch size={10} aria-hidden="true" />
                  <span>隔离分支</span>
                </label>
              )}
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-primary"
              disabled={busy}
              onClick={() => {
                if (resolvedReady.kind === "transition_active") {
                  onTransition?.("active");
                } else if (onHandoffDispatch) {
                  void onHandoffDispatch({
                    roleId: "orchestrator",
                    ...(supportsIsolatedCheckout
                      ? {
                          isolation: useIso ? "isolated" : "in_place",
                          createWorktree: useIso,
                        }
                      : {}),
                    ...(stageReadyHint?.sessionId
                      ? { handoffFromSessionId: stageReadyHint.sessionId }
                      : {}),
                    ...(stageReadyHint?.summary
                      ? { handoffSummary: stageReadyHint.summary }
                      : {}),
                    openSessionAfterDispatch: true,
                  });
                } else {
                  onTransition?.("active");
                }
              }}
              data-testid="work-decision-handoff-execute"
            >
              <Play size={11} aria-hidden="true" />
              <span>{resolvedReady.label}</span>
            </button>
          </div>
        )}
      </div>,
    );
  } else if (work.status === "shaping") {
    const isDiscussing = work.liveExecution?.state === "discussing";
    const stageReadyHint = readWorkStageReadyHint(work);
    const useIso = supportsIsolatedCheckout && isolateChecked;
    strips.push(
      <div
        key="shaping"
        className={`wk-inline-decision-strip st-shaping${stageReadyHint ? " is-stage-ready" : ""}`}
        data-testid="work-inline-decision-shaping"
      >
        <div className="wk-inline-decision-text">
          <span className="wk-inline-decision-title">
            {stageReadyHint
              ? "✦ 规格已就绪 · 可提交方案评审"
              : isDiscussing
                ? "立项规划中 · 需求对齐与方案细化"
                : "立项阶段 · 待与规划师对齐方案"}
          </span>
          <span className="wk-inline-decision-sub">
            {stageReadyHint?.summary ||
              work.liveExecution?.summary ||
              "在规划对话中聊透需求与边界并落盘规格后，提交方案评审由独立 reviewer 盲审"}
          </span>
        </div>
        {showActions && (onTransition || onHandoffDispatch) && (
          <div className="wk-inline-decision-btns">
            {onTransition && (
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-primary"
                disabled={busy}
                onClick={() => onTransition("plan_review")}
                data-testid="work-stage-action-ready"
              >
                提交方案评审 →
              </button>
            )}
            {onHandoffDispatch && (
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-secondary"
                disabled={busy}
                onClick={() =>
                  void onHandoffDispatch({
                    roleId: "orchestrator",
                    ...(supportsIsolatedCheckout
                      ? {
                          isolation: useIso ? "isolated" : "in_place",
                          createWorktree: useIso,
                        }
                      : {}),
                    ...(stageReadyHint?.sessionId
                      ? { handoffFromSessionId: stageReadyHint.sessionId }
                      : {}),
                    ...(stageReadyHint?.summary
                      ? { handoffSummary: stageReadyHint.summary }
                      : {}),
                    openSessionAfterDispatch: true,
                  })
                }
                data-testid="work-stage-action-mark-ready"
              >
                直接移交执行
              </button>
            )}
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
    const autoPassed = isWorkAutoPassed(work);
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
              : autoPassed
                ? "独立审查已自动通过并归档"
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
  readonly onSendBackFinding?: (reason: string) => void;
  readonly onSelectSession?: (sessionId: string) => void;
  readonly resolveImageSrc?: (src: string) => Promise<string | null>;
}

const STAGE_REVERSE_ORDER: readonly ArtifactStageGroupKey[] = [
  "done",
  "review",
  "active",
  "ready",
  "plan_review",
  "shaping",
  "blocked",
  "superseded",
  "composted",
  UNLABELED_ARTIFACT_STAGE,
];

export function findPrimarySpecBriefArtifact(
  artifacts?: readonly WorkArtifactDto[] | null,
): {
  readonly artifact: WorkArtifactDto;
  readonly envelope: SpecBriefL2Envelope;
} | null {
  if (!artifacts || artifacts.length === 0) return null;
  let best: {
    readonly artifact: WorkArtifactDto;
    readonly envelope: SpecBriefL2Envelope;
    readonly ts: number;
  } | null = null;
  for (const art of artifacts) {
    if (art.kind !== "spec") continue;
    if (art.freshness && art.freshness !== "fresh") continue;
    const parsed = parseWorkArtifactL2Envelope(art.l2Detail);
    if (!isSpecBriefEnvelope(parsed)) continue;
    const ts = art.createdAt ? Date.parse(art.createdAt) : 0;
    const safeTs = Number.isFinite(ts) ? ts : 0;
    if (!best || safeTs > best.ts) {
      best = { artifact: art, envelope: parsed, ts: safeTs };
    }
  }
  return best ? { artifact: best.artifact, envelope: best.envelope } : null;
}

const PROMOTABLE_WORK_ARTIFACT_KINDS: ReadonlySet<WorkArtifactKind> = new Set([
  "spec",
  "decision",
  "digest",
  "note",
]);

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
  onSendBackFinding,
  onSelectSession,
  resolveImageSrc,
}: WorkStageArtifactsSectionProps) {
  const { bridge, snapshot } = useMetisBridge();
  const nodeRolesCatalog = snapshot?.rolesByNode?.[nodeId];
  const currentStage = resolveEffectiveMainlineStage(work, runsCount);
  const projectedSpecArtifactId = useMemo(
    () =>
      isWorkSpecLocked(work)
        ? null
        : (findPrimarySpecBriefArtifact(artifacts)?.artifact.id ?? null),
    [artifacts, work],
  );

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
                      const structuredEnvelope = parseWorkArtifactL2Envelope(art.l2Detail);
                      const isProjectedSpec =
                        projectedSpecArtifactId !== null &&
                        art.id === projectedSpecArtifactId;
                      const canPromoteArtifact =
                        PROMOTABLE_WORK_ARTIFACT_KINDS.has(art.kind) &&
                        Boolean(effectiveCwd && nodeId);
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

                      const reviewerSessionId =
                        art.kind === "review" &&
                        typeof art.l2Detail?.reviewerSessionId === "string"
                          ? art.l2Detail.reviewerSessionId.trim()
                          : "";
                      const hasReviewerSession =
                        Boolean(reviewerSessionId) &&
                        Boolean(onSelectSession) &&
                        (snapshot?.sessions ?? []).some(
                          (s) => s.id === reviewerSessionId && !s.archived,
                        );

                      return (
                        <div
                          key={art.id}
                          className={`wk-art-item${artOpen ? " is-open" : ""}`}
                          data-testid={`work-stage-artifact-${art.id}`}
                        >
                          <div className="wk-art-head-row">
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
                              {isProjectedSpec && (
                                <span
                                  className="wk-tag tone-muted"
                                  data-testid="work-artifact-projected-badge"
                                  title="该方案架构摘要已在上方「方案说明」区直接呈现"
                                >
                                  已投影至方案说明
                                </span>
                              )}
                              {art.originRoleId && (
                                <span
                                  className="wk-tag tone-muted"
                                  title={art.originRoleId}
                                >
                                  {formatWorkRoleLabel(art.originRoleId, nodeRolesCatalog)}
                                </span>
                              )}
                              {art.createdAt && (
                                <span className="wk-art-time mono tnum">
                                  {formatRelativeIso(art.createdAt)}
                                </span>
                              )}
                            </button>
                            {hasReviewerSession && (
                              <button
                                type="button"
                                className="work-link-btn wk-art-open-review-session"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onSelectSession!(reviewerSessionId);
                                }}
                                data-testid="review-artifact-open-session"
                                data-reviewer-session-id={reviewerSessionId}
                                title="打开独立 reviewer 完整审查对话"
                              >
                                查看审查过程 →
                              </button>
                            )}
                          </div>

                          {structuredEnvelope && !isProjectedSpec && (
                            <WorkStructuredBriefCard
                              envelope={structuredEnvelope}
                              rawExpanded={artOpen}
                              onToggleRaw={() =>
                                handleToggleArtifact(art.id, art.kind)
                              }
                              onOpenFile={onOpenFile}
                              onSendBackFinding={onSendBackFinding}
                            />
                          )}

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
                                <span className="wk-art-provenance-meta">
                                  <span>
                                    产生阶段：
                                    {formatArtifactStageGroupLabel(art.stageKey)}
                                  </span>
                                  {art.originRoleId && (
                                    <span>
                                      · 来源：
                                      {formatWorkRoleLabel(
                                        art.originRoleId,
                                        nodeRolesCatalog,
                                      )}
                                    </span>
                                  )}
                                </span>
                                {canPromoteArtifact && (
                                  <PromoteArtifactPopover
                                    nodeId={nodeId}
                                    cwd={effectiveCwd}
                                    workId={work.id}
                                    artifactId={art.id}
                                    defaultTargetPath={buildDefaultWorkArtifactPromotePath(
                                      {
                                        kind: art.kind,
                                        title: art.title,
                                        id: art.id,
                                      },
                                    )}
                                    placement="up"
                                    testId={`work-artifact-promote-${art.id}`}
                                    onOpenFile={onOpenFile}
                                  />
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
  readonly nodeId?: string;
  readonly effectiveCwd?: string;
  readonly work: WorkRecordDto;
  readonly artifacts?: readonly WorkArtifactDto[];
  readonly fallbackProse?: string;
  readonly allowEdit?: boolean;
  readonly busy?: boolean;
  readonly onSaveSpec?: (nextSpec: string) => Promise<void>;
  readonly onUnlockSpec?: () => Promise<void>;
  readonly onOpenFile?: (target: ParsedFileReference) => void;
  readonly resolveImageSrc?: (src: string) => Promise<string | null>;
}

export function WorkSpecSection({
  nodeId,
  effectiveCwd,
  work,
  artifacts,
  fallbackProse = "",
  allowEdit = false,
  busy = false,
  onSaveSpec,
  onUnlockSpec,
  onOpenFile,
  resolveImageSrc,
}: WorkSpecSectionProps) {
  const { bridge } = useMetisBridge();
  const [expanded, setExpanded] = useState(work.status === "shaping");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [weaveRawOpen, setWeaveRawOpen] = useState(false);
  const [weaveRawContent, setWeaveRawContent] = useState<string | null>(null);
  const [weaveRawLoading, setWeaveRawLoading] = useState(false);
  const [lockedBriefOpen, setLockedBriefOpen] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const primarySpecBrief = useMemo(
    () => findPrimarySpecBriefArtifact(artifacts),
    [artifacts],
  );
  const primarySpecArtifactId = primarySpecBrief?.artifact.id ?? null;
  const primarySpecArtifactIdRef = useRef<string | null>(primarySpecArtifactId);
  primarySpecArtifactIdRef.current = primarySpecArtifactId;

  useEffect(() => {
    setExpanded(work.status === "shaping");
    setEditing(false);
    setWeaveRawOpen(false);
    setWeaveRawContent(null);
    setWeaveRawLoading(false);
    setLockedBriefOpen(false);
  }, [work.id, work.status]);

  useEffect(() => {
    setWeaveRawOpen(false);
    setWeaveRawContent(null);
    setWeaveRawLoading(false);
  }, [primarySpecArtifactId]);

  const prose = work.livingSpec?.trim() || fallbackProse.trim();
  const hasExpectedOutputs = Boolean(
    work.expectedOutputs && work.expectedOutputs.length > 0,
  );
  const locked = isWorkSpecLocked(work);
  const useWeaveProjection = Boolean(primarySpecBrief && !locked);

  const handleToggleWeaveRaw = useCallback(async () => {
    if (weaveRawOpen) {
      setWeaveRawOpen(false);
      return;
    }
    setWeaveRawOpen(true);
    if (
      weaveRawContent !== null ||
      !primarySpecBrief ||
      !nodeId ||
      !bridge.readWorkArtifact
    ) {
      return;
    }
    const requestedArtifactId = primarySpecBrief.artifact.id;
    setWeaveRawLoading(true);
    try {
      const res = await bridge.readWorkArtifact(nodeId, {
        artifactId: requestedArtifactId,
        layer: "l3",
        maxBytes: 256 * 1024,
      });
      if (
        !mountedRef.current ||
        primarySpecArtifactIdRef.current !== requestedArtifactId
      ) {
        return;
      }
      if (res.ok && res.data?.cas?.content) {
        setWeaveRawContent(res.data.cas.content);
      }
    } catch {
      /* fallback to livingSpec prose */
    } finally {
      if (
        mountedRef.current &&
        primarySpecArtifactIdRef.current === requestedArtifactId
      ) {
        setWeaveRawLoading(false);
      }
    }
  }, [
    bridge,
    nodeId,
    primarySpecBrief,
    weaveRawContent,
    weaveRawOpen,
  ]);

  if (!prose && !primarySpecBrief && !hasExpectedOutputs && !allowEdit) {
    return null;
  }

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

  const weaveMarkdown = weaveRawContent?.trim() || prose;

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
          {useWeaveProjection ? (
            <button
              type="button"
              className="work-link-btn"
              onClick={() => void handleToggleWeaveRaw()}
              data-testid="work-spec-toggle-btn"
            >
              {weaveRawOpen ? "收起原文" : "展开全文"}
            </button>
          ) : (
            prose && (
              <button
                type="button"
                className="work-link-btn"
                onClick={() => setExpanded((v) => !v)}
                data-testid="work-spec-toggle-btn"
              >
                {expanded ? "收起" : "展开全文"}
              </button>
            )
          )}
          {primarySpecBrief && nodeId && effectiveCwd && (
            <PromoteArtifactPopover
              nodeId={nodeId}
              cwd={effectiveCwd}
              workId={work.id}
              artifactId={primarySpecBrief.artifact.id}
              defaultTargetPath={buildDefaultWorkArtifactPromotePath({
                kind: "spec",
                title: primarySpecBrief.artifact.title || work.title,
                id: primarySpecBrief.artifact.id,
              })}
              testId="work-spec-promote-btn"
              onOpenFile={onOpenFile}
            />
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
              <span>编辑说明</span>
            </button>
          )}
        </div>
      </div>

      {useWeaveProjection && primarySpecBrief ? (
        <div className="wk-spec-weave" data-testid="work-spec-weave-brief">
          <SpecBriefView
            envelope={primarySpecBrief.envelope}
            rawExpanded={weaveRawOpen}
            onToggleRaw={() => void handleToggleWeaveRaw()}
            onOpenFile={onOpenFile}
            hideRawToggle
          />
          {weaveRawOpen && (
            <div className="wk-spec-full" data-testid="work-spec-expanded">
              {weaveRawLoading && !weaveMarkdown ? (
                <div className="work-muted-hint">正在读取完整规格原文…</div>
              ) : weaveMarkdown ? (
                <MarkdownBody
                  content={weaveMarkdown}
                  compact
                  onOpenFile={onOpenFile}
                  resolveImageSrc={resolveImageSrc}
                />
              ) : (
                <div className="work-muted-hint">暂无额外规格原文</div>
              )}
            </div>
          )}
        </div>
      ) : (
        <>
          {!prose ? (
            <div className="work-muted-hint">
              还没有填写方案说明，点击右上角「编辑说明」补充目标与约束。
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

          {locked && primarySpecBrief && (
            <div className="wk-spec-locked-brief-wrap">
              <button
                type="button"
                className="work-link-btn"
                aria-expanded={lockedBriefOpen}
                onClick={() => setLockedBriefOpen((v) => !v)}
                data-testid="work-spec-locked-brief-toggle"
              >
                {lockedBriefOpen ? (
                  <ChevronDown size={11} aria-hidden="true" />
                ) : (
                  <ChevronRight size={11} aria-hidden="true" />
                )}
                <span>
                  {lockedBriefOpen ? "收起架构摘要" : "展开架构摘要"}
                </span>
              </button>
              {lockedBriefOpen && (
                <SpecBriefView
                  envelope={primarySpecBrief.envelope}
                  hideRawToggle
                  onOpenFile={onOpenFile}
                />
              )}
            </div>
          )}
        </>
      )}

      {hasExpectedOutputs && work.expectedOutputs && (
        <WorkExpectedOutputsList
          expectedOutputs={work.expectedOutputs}
          artifacts={artifacts}
          onOpenFile={onOpenFile}
        />
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// SHARED COMPONENT 8: WorkIntegrationStatusBanner (M3 Refinery & In-Place Commit)
// ---------------------------------------------------------------------------

export interface WorkIntegrationStatusBannerProps {
  readonly work: WorkRecordDto;
  readonly isInPlaceGit: boolean;
  readonly busy?: boolean;
  readonly compact?: boolean;
  readonly commitInPlace: boolean;
  readonly commitMessage: string;
  readonly onToggleCommitInPlace: (next: boolean) => void;
  readonly onChangeCommitMessage: (msg: string) => void;
  readonly onRetryLanding?: () => void;
  readonly onConfirmInPlaceCommit?: (opts: {
    readonly commitPaths: readonly string[];
    readonly commitMessage: string;
  }) => void;
  readonly onSkipInPlaceCommit?: () => void;
  readonly onOpenFileDiff?: (relPath: string) => void;
  readonly onEnterSession?: () => void;
}

export function WorkIntegrationStatusBanner({
  work,
  isInPlaceGit,
  busy = false,
  compact = false,
  commitInPlace,
  commitMessage,
  onToggleCommitInPlace,
  onChangeCommitMessage,
  onRetryLanding,
  onConfirmInPlaceCommit,
  onSkipInPlaceCommit,
  onOpenFileDiff,
  onEnterSession,
}: WorkIntegrationStatusBannerProps) {
  const liveState = work.liveExecution?.state;
  const parsedAwaiting = useMemo(
    () => parseWorkAwaitingLandingTrait(work.traits?.awaitingLanding),
    [work.traits?.awaitingLanding],
  );
  const inPlaceAwaiting =
    parsedAwaiting?.mode === "in_place_commit" ? parsedAwaiting : null;
  const worktreeAwaiting =
    parsedAwaiting?.mode === "worktree_overlap" ? parsedAwaiting : null;

  const conflictInfo = useMemo(
    () => resolveWorkIntegrationConflictInfo(work),
    [work],
  );

  const disputedByPath = useMemo(() => {
    const map = new Map<string, WorkInPlaceDisputedFileDto>();
    for (const item of inPlaceAwaiting?.disputedFiles ?? []) {
      if (!map.has(item.path)) {
        map.set(item.path, item);
      }
    }
    return map;
  }, [inPlaceAwaiting]);

  const cleanCandidatePaths = useMemo(() => {
    if (!inPlaceAwaiting) return [] as readonly string[];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const p of inPlaceAwaiting.candidatePaths) {
      if (!disputedByPath.has(p) && !seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
    for (const p of inPlaceAwaiting.preselectedPaths) {
      if (!disputedByPath.has(p) && !seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    }
    return out;
  }, [disputedByPath, inPlaceAwaiting]);

  const allCandidatePaths = useMemo(() => {
    if (!inPlaceAwaiting) return [] as readonly string[];
    const set = new Set<string>([
      ...inPlaceAwaiting.disputedFiles.map((d) => d.path),
      ...cleanCandidatePaths,
    ]);
    return [...set];
  }, [cleanCandidatePaths, inPlaceAwaiting]);

  const allCandidateSet = useMemo(
    () => new Set(allCandidatePaths),
    [allCandidatePaths],
  );
  const allCandidateKey = allCandidatePaths.join("\0");

  const preselectedKey = inPlaceAwaiting
    ? `${work.id}:${inPlaceAwaiting.updatedAt ?? ""}:${inPlaceAwaiting.preselectedPaths.join("\0")}`
    : "";

  const [selectedPaths, setSelectedPaths] = useState<readonly string[]>(() =>
    inPlaceAwaiting ? [...inPlaceAwaiting.preselectedPaths] : [],
  );
  const [filesExpanded, setFilesExpanded] = useState<boolean>(true);

  useEffect(() => {
    if (inPlaceAwaiting) {
      setSelectedPaths([...inPlaceAwaiting.preselectedPaths]);
      setFilesExpanded(true);
    } else {
      setSelectedPaths([]);
    }
  }, [preselectedKey]);

  useEffect(() => {
    if (!inPlaceAwaiting) return;
    setSelectedPaths((prev) => {
      const filtered = prev.filter((p) => allCandidateSet.has(p));
      return filtered.length === prev.length ? prev : filtered;
    });
  }, [allCandidateKey]);

  const effectiveSelectedPaths = useMemo(
    () => selectedPaths.filter((p) => allCandidateSet.has(p)),
    [allCandidateSet, selectedPaths],
  );
  const selectedSet = useMemo(
    () => new Set(effectiveSelectedPaths),
    [effectiveSelectedPaths],
  );

  const toggleCandidatePath = useCallback((relPath: string, checked: boolean) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (checked) {
        next.add(relPath);
      } else {
        next.delete(relPath);
      }
      return [...next].sort();
    });
  }, []);

  const showIntegrating = work.status === "review" && liveState === "integrating";
  const showInPlaceAwaiting =
    work.status === "review" &&
    !showIntegrating &&
    liveState !== "auditing" &&
    Boolean(inPlaceAwaiting);
  const showWorktreeAwaiting =
    work.status === "review" &&
    !showIntegrating &&
    liveState !== "auditing" &&
    !showInPlaceAwaiting &&
    (liveState === "awaiting_landing" || Boolean(worktreeAwaiting));
  const showMergeConflict =
    work.status === "review" &&
    !showIntegrating &&
    liveState !== "auditing" &&
    !showInPlaceAwaiting &&
    (liveState === "merge_conflict" || Boolean(conflictInfo));
  const showInPlaceCommitBar =
    work.status === "review" &&
    isInPlaceGit &&
    !showIntegrating &&
    !showInPlaceAwaiting &&
    !showWorktreeAwaiting &&
    !showMergeConflict;

  if (
    !showIntegrating &&
    !showInPlaceAwaiting &&
    !showWorktreeAwaiting &&
    !showMergeConflict &&
    !showInPlaceCommitBar
  ) {
    return null;
  }

  const selectedCount = effectiveSelectedPaths.length;
  const defaultCommitMsg = buildDefaultInPlaceCommitMessage(work);

  return (
    <div
      className={`wk-integration-stack${compact ? " is-compact" : ""}`}
      data-testid="work-integration-stack"
    >
      {showIntegrating && (
        <div
          className="wk-integration-banner tone-accent"
          role="status"
          data-testid="work-integration-banner-integrating"
        >
          <GitMerge size={13} aria-hidden="true" />
          <span className="wk-integration-text">
            {work.liveExecution?.summary || "正在将隔离分支变基并快进合入主分支…"}
          </span>
        </div>
      )}

      {showInPlaceAwaiting && inPlaceAwaiting && (
        <div
          className={`wk-integration-banner wk-inplace-awaiting-card ${
            inPlaceAwaiting.reason === "hygiene_or_commit_blocked"
              ? "tone-danger"
              : "tone-warn"
          }`}
          role="status"
          data-testid="work-integration-banner-awaiting"
          data-awaiting-mode="in_place_commit"
        >
          <div className="wk-inplace-awaiting-head">
            <AlertTriangle size={13} aria-hidden="true" />
            <div className="wk-integration-body">
              <div className="wk-integration-text">
                <strong>
                  {inPlaceAwaiting.autoPassedByReview === true
                    ? "独立审查已通过 · 仍有未提交改动待确认"
                    : "原地工作区仍有未提交改动待确认"}
                </strong>
              </div>
              {inPlaceAwaiting.blockDetail && (
                <div className="wk-integration-paths">
                  {inPlaceAwaiting.blockDetail}
                </div>
              )}
            </div>
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-ghost"
              aria-expanded={filesExpanded}
              onClick={() => setFilesExpanded((v) => !v)}
              data-testid="work-inplace-files-toggle"
            >
              {filesExpanded ? (
                <ChevronDown size={11} aria-hidden="true" />
              ) : (
                <ChevronRight size={11} aria-hidden="true" />
              )}
              <span>
                已选 {selectedCount}/{allCandidatePaths.length}
              </span>
            </button>
          </div>

          {filesExpanded && (
            <div
              className="wk-inplace-file-section"
              data-testid="work-inplace-file-list"
            >
              {allCandidatePaths.length > 0 && (
                <div className="wk-inplace-quick-select">
                  {inPlaceAwaiting.preselectedPaths.length > 0 && (
                    <button
                      type="button"
                      className="work-btn work-btn-xs work-btn-ghost"
                      disabled={busy}
                      onClick={() =>
                        setSelectedPaths([...inPlaceAwaiting.preselectedPaths])
                      }
                      data-testid="work-inplace-select-clean-btn"
                    >
                      仅选纯净文件 ({inPlaceAwaiting.preselectedPaths.length})
                    </button>
                  )}
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-ghost"
                    disabled={busy}
                    onClick={() => setSelectedPaths([...allCandidatePaths])}
                    data-testid="work-inplace-select-all-btn"
                  >
                    全选 ({allCandidatePaths.length})
                  </button>
                  <button
                    type="button"
                    className="work-btn work-btn-xs work-btn-ghost"
                    disabled={busy}
                    onClick={() => setSelectedPaths([])}
                    data-testid="work-inplace-select-none-btn"
                  >
                    清空
                  </button>
                </div>
              )}

              {inPlaceAwaiting.disputedFiles.length > 0 && (
                <div
                  className="wk-inplace-file-group"
                  data-testid="work-inplace-disputed-group"
                >
                  <div className="wk-inplace-file-group-label">
                    需核对争议文件（{inPlaceAwaiting.disputedFiles.length}）
                  </div>
                  {inPlaceAwaiting.disputedFiles.map((item) => {
                    const meta = formatWorkInPlaceDisputeReason(item.reason);
                    const checked = selectedSet.has(item.path);
                    return (
                      <div
                        key={`disputed:${item.path}`}
                        className="wk-inplace-file-row is-disputed"
                        data-testid={`work-inplace-disputed-row-${item.path}`}
                      >
                        <MetisCheckbox
                          checked={checked}
                          disabled={busy}
                          ariaLabel={`选择争议文件 ${item.path}`}
                          onChange={(next) =>
                            toggleCandidatePath(item.path, next)
                          }
                          testId={`work-inplace-file-check-${item.path}`}
                        />
                        <span
                          className="wk-inplace-file-path mono"
                          title={item.detail ?? item.path}
                        >
                          {item.path}
                        </span>
                        <span
                          className={`wk-tag tone-${meta.tone} wk-inplace-dispute-chip`}
                          title={item.detail ?? meta.label}
                          data-testid={`work-inplace-dispute-chip-${item.path}`}
                        >
                          {meta.label}
                        </span>
                        {onOpenFileDiff && (
                          <button
                            type="button"
                            className="work-btn work-btn-xs work-btn-ghost"
                            onClick={() => onOpenFileDiff(item.path)}
                            data-testid={`work-inplace-view-diff-${item.path}`}
                          >
                            <FileDiff size={11} aria-hidden="true" />
                            <span>查看变更</span>
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {cleanCandidatePaths.length > 0 && (
                <div
                  className="wk-inplace-file-group"
                  data-testid="work-inplace-clean-group"
                >
                  <div className="wk-inplace-file-group-label">
                    已自动预选的纯净归属文件（{cleanCandidatePaths.length}）
                  </div>
                  {cleanCandidatePaths.map((relPath) => {
                    const checked = selectedSet.has(relPath);
                    return (
                      <div
                        key={`clean:${relPath}`}
                        className="wk-inplace-file-row"
                        data-testid={`work-inplace-clean-row-${relPath}`}
                      >
                        <MetisCheckbox
                          checked={checked}
                          disabled={busy}
                          ariaLabel={`选择归属文件 ${relPath}`}
                          onChange={(next) =>
                            toggleCandidatePath(relPath, next)
                          }
                          testId={`work-inplace-file-check-${relPath}`}
                        />
                        <span
                          className="wk-inplace-file-path mono"
                          title={relPath}
                        >
                          {relPath}
                        </span>
                        {onOpenFileDiff && (
                          <button
                            type="button"
                            className="work-btn work-btn-xs work-btn-ghost"
                            onClick={() => onOpenFileDiff(relPath)}
                            data-testid={`work-inplace-view-diff-${relPath}`}
                          >
                            <FileDiff size={11} aria-hidden="true" />
                            <span>查看变更</span>
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <div className="wk-inplace-awaiting-footer">
            <input
              type="text"
              className="st-input wk-inplace-commit-input mono"
              value={commitMessage}
              disabled={busy}
              onChange={(e) => onChangeCommitMessage(e.target.value)}
              placeholder={defaultCommitMsg}
              aria-label="提交说明"
              data-testid="work-inplace-commit-input"
            />
            <div className="wk-integration-actions">
              {onConfirmInPlaceCommit && (
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-primary"
                  disabled={busy || selectedCount === 0}
                  onClick={() =>
                    onConfirmInPlaceCommit({
                      commitPaths: effectiveSelectedPaths,
                      commitMessage: commitMessage.trim() || defaultCommitMsg,
                    })
                  }
                  data-testid="work-inplace-confirm-commit-btn"
                >
                  <Check size={11} aria-hidden="true" />
                  <span>确认提交已选 ({selectedCount}) 并完成</span>
                </button>
              )}
              {onSkipInPlaceCommit && (
                <button
                  type="button"
                  className="work-btn work-btn-xs work-btn-secondary"
                  disabled={busy}
                  onClick={onSkipInPlaceCommit}
                  data-testid="work-inplace-skip-commit-btn"
                >
                  <span>仅标记完成（不提交）</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {showWorktreeAwaiting && (
        <div
          className="wk-integration-banner tone-warn"
          role="status"
          data-testid="work-integration-banner-awaiting"
          data-awaiting-mode="worktree_overlap"
        >
          <AlertTriangle size={13} aria-hidden="true" />
          <div className="wk-integration-body">
            <div className="wk-integration-text">
              主工作区存在未提交的重叠改动，为保护你的未保存内容已暂缓合入
              {worktreeAwaiting?.targetBranch
                ? `（目标：${worktreeAwaiting.targetBranch}）`
                : ""}
              。
            </div>
            {worktreeAwaiting?.overlappingPaths &&
              worktreeAwaiting.overlappingPaths.length > 0 && (
                <div className="wk-integration-paths mono">
                  重叠文件：{worktreeAwaiting.overlappingPaths.slice(0, 6).join(", ")}
                </div>
              )}
          </div>
          {onRetryLanding && (
            <button
              type="button"
              className="work-btn work-btn-xs work-btn-primary"
              disabled={busy}
              onClick={onRetryLanding}
              data-testid="work-retry-landing-btn"
            >
              <GitMerge size={11} aria-hidden="true" />
              <span>重试合入主分支</span>
            </button>
          )}
        </div>
      )}

      {showMergeConflict && (
        <div
          className={`wk-integration-banner ${
            conflictInfo?.kind === "contract_drift_failed"
              ? "tone-warn"
              : "tone-danger"
          }`}
          role="alert"
          data-testid="work-integration-banner-conflict"
          data-conflict-reason={conflictInfo?.kind ?? "merge_conflict"}
        >
          <AlertTriangle size={13} aria-hidden="true" />
          <div className="wk-integration-body">
            {conflictInfo?.kind === "contract_drift_failed" ? (
              <>
                <div className="wk-integration-text">
                  主分支{conflictInfo.targetBranch ? ` ${conflictInfo.targetBranch} ` : ""}共享契约有更新，自动增量校验未通过（无代码合并冲突），已保留隔离环境现场。
                </div>
                {conflictInfo.driftPaths.length > 0 && (
                  <div
                    className="wk-integration-paths mono"
                    data-testid="work-integration-drift-paths"
                  >
                    漂移契约：{conflictInfo.driftPaths.slice(0, 6).join(", ")}
                  </div>
                )}
                {conflictInfo.stderr && (
                  <div
                    className="wk-integration-paths mono"
                    data-testid="work-integration-conflict-stderr"
                  >
                    校验输出：{conflictInfo.stderr}
                  </div>
                )}
              </>
            ) : conflictInfo?.kind === "fast_forward_failed" ? (
              <>
                <div className="wk-integration-text">
                  自动快进合入{conflictInfo.targetBranch ? ` ${conflictInfo.targetBranch}` : ""}未完成，已保留隔离环境现场待处理。
                </div>
                {conflictInfo.stderr && (
                  <div
                    className="wk-integration-paths mono"
                    data-testid="work-integration-conflict-stderr"
                  >
                    原因：{conflictInfo.stderr}
                  </div>
                )}
              </>
            ) : (
              <>
                <div className="wk-integration-text">
                  自动合入{conflictInfo?.targetBranch ? ` ${conflictInfo.targetBranch}` : ""}存在代码合并冲突，已保留隔离环境现场待处理。
                </div>
                {conflictInfo && conflictInfo.conflictPaths.length > 0 && (
                  <div
                    className="wk-integration-paths mono"
                    data-testid="work-integration-conflict-paths"
                  >
                    冲突文件：{conflictInfo.conflictPaths.slice(0, 6).join(", ")}
                  </div>
                )}
              </>
            )}
          </div>
          <div className="wk-integration-actions">
            {onEnterSession && (
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-secondary"
                onClick={onEnterSession}
              >
                <span>接管排查</span>
              </button>
            )}
            {onRetryLanding && (
              <button
                type="button"
                className="work-btn work-btn-xs work-btn-primary"
                disabled={busy}
                onClick={onRetryLanding}
                data-testid="work-retry-landing-btn"
              >
                <GitMerge size={11} aria-hidden="true" />
                <span>重试合入主分支</span>
              </button>
            )}
          </div>
        </div>
      )}

      {showInPlaceCommitBar && (
        <div
          className="wk-inplace-commit-bar"
          data-testid="work-inplace-commit-bar"
        >
          <button
            type="button"
            aria-pressed={commitInPlace}
            className={`st-model-chip ${commitInPlace ? "active" : ""}`}
            disabled={busy}
            onClick={() => onToggleCommitInPlace(!commitInPlace)}
            data-testid="work-inplace-commit-toggle"
          >
            {commitInPlace && <Check size={11} aria-hidden="true" />}
            <span>同时按归属路径提交 Commit</span>
          </button>
          {commitInPlace && (
            <input
              type="text"
              className="st-input wk-inplace-commit-input mono"
              value={commitMessage}
              disabled={busy}
              onChange={(e) => onChangeCommitMessage(e.target.value)}
              placeholder="feat(scope): commit subject"
              aria-label="提交说明"
              data-testid="work-inplace-commit-input"
            />
          )}
        </div>
      )}
    </div>
  );
}
