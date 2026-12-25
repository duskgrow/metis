import type {
  TurnDeliverable,
  WorkActionType,
  WorkArtifactKind,
  WorkCadence,
  WorkDigestResponse,
  WorkFrictionClusterKind,
  WorkGlassBoxCardDto,
  WorkHostSnapshotState,
  WorkLensKind,
  WorkRecordDto,
  WorkRiskLevel,
  WorkStatus,
} from "../bridge/types";

export type WorkLensFilter =
  | "all"
  | "attention"
  | "ready"
  | "once"
  | "decaying"
  | "recurring"
  | "evolution"
  | "composted";

export interface WorkLensTabDef {
  readonly id: WorkLensFilter;
  readonly label: string;
}

export const WORK_LENS_TABS: readonly WorkLensTabDef[] = [
  { id: "all", label: "全部" },
  { id: "attention", label: "待确认/分歧" },
  { id: "ready", label: "待开始" },
  { id: "once", label: "工程/项目" },
  { id: "decaying", label: "学习" },
  { id: "recurring", label: "周期习惯" },
  { id: "evolution", label: "流程改进" },
  { id: "composted", label: "已归档" },
];

export function resolveActiveLensKind(
  lens: WorkLensFilter,
): WorkLensKind | null {
  if (lens === "decaying") return "learning";
  if (lens === "recurring") return "life";
  if (lens === "evolution") return "evolution";
  return null;
}

export function isEvolutionMetaWork(work: WorkRecordDto): boolean {
  return work.traits.metaWork === true || work.traits.lens === "evolution";
}

export const FRICTION_KIND_LABEL: Readonly<
  Record<WorkFrictionClusterKind, string>
> = {
  guard_override: "护栏覆写",
  run_handback: "任务退回",
  contradiction: "方案矛盾",
  supersede_churn: "频繁替代",
  friction: "流程摩擦",
};

export const LIFE_PILLAR_LABEL: Readonly<Record<string, string>> = {
  health: "健康",
  craft: "精进",
  mind: "心智",
  relationships: "关系",
  finance: "财务",
  general: "通用",
};

export function formatLifePillarLabel(pillar: string): string {
  const key = pillar.trim().toLowerCase();
  return LIFE_PILLAR_LABEL[key] ?? pillar;
}

export function formatLifeRhythmSummary(
  cadenceState: Readonly<Record<string, unknown>>,
): string {
  const parts: string[] = [];
  const rawStreak =
    typeof cadenceState.currentStreak === "number"
      ? cadenceState.currentStreak
      : typeof cadenceState.streak === "number"
        ? cadenceState.streak
        : undefined;
  if (rawStreak !== undefined && Number.isFinite(rawStreak)) {
    parts.push(`连续 ${Math.max(0, Math.trunc(rawStreak))} 次`);
  }
  if (
    typeof cadenceState.bestStreak === "number" &&
    Number.isFinite(cadenceState.bestStreak) &&
    cadenceState.bestStreak > 0
  ) {
    parts.push(`最佳 ${Math.trunc(cadenceState.bestStreak)}`);
  }
  if (
    typeof cadenceState.skipCount === "number" &&
    Number.isFinite(cadenceState.skipCount) &&
    cadenceState.skipCount > 0
  ) {
    parts.push(`温和跳过 ${Math.trunc(cadenceState.skipCount)} 次`);
  }
  return parts.join(" · ");
}

export function formatEvolutionResultBanner(
  createdCount: number,
  skippedCount: number,
): string {
  return `流程复盘完成：新增 ${createdCount} 条改进项 / 跳过 ${skippedCount} 条已有项`;
}

export const WORK_STATUS_VALUES: readonly WorkStatus[] = [
  "shaping",
  "ready",
  "active",
  "blocked",
  "review",
  "done",
  "superseded",
  "composted",
];

/** Canonical Chinese Work status labels (single source of truth across Desktop). */
export const WORK_STATUS_LABEL: Readonly<Record<WorkStatus, string>> = {
  shaping: "构想",
  ready: "待开始",
  active: "进行中",
  blocked: "阻塞",
  review: "待确认",
  done: "已完成",
  superseded: "已替换",
  composted: "已放弃",
};

const WORK_STATUS_SET: ReadonlySet<string> = new Set(WORK_STATUS_VALUES);

export function isWorkStatus(raw: string): raw is WorkStatus {
  return WORK_STATUS_SET.has(raw);
}

export function normalizeWorkStatus(
  raw: string | undefined | null,
): WorkStatus | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  return isWorkStatus(trimmed) ? trimmed : null;
}

export function formatWorkStatusLabel(raw: string | undefined | null): string {
  const status = normalizeWorkStatus(raw);
  if (status) return WORK_STATUS_LABEL[status];
  return typeof raw === "string" ? raw : "";
}

export function formatWorkAccessibleLabel(
  title: string,
  status: WorkStatus,
): string {
  return `${title} · ${WORK_STATUS_LABEL[status]}`;
}

export const WORK_CADENCE_LABEL: Readonly<Record<WorkCadence, string>> = {
  once: "一次交付",
  decaying: "学习衰减",
  recurring: "周期节律",
};

export const WORK_RISK_LABEL: Readonly<Record<WorkRiskLevel, string>> = {
  low: "低风险",
  medium: "中风险",
  high: "高风险",
  critical: "极高风险",
};

export const WORK_ARTIFACT_KIND_LABEL: Readonly<Record<WorkArtifactKind, string>> = {
  diff: "变更",
  decision: "决策",
  lesson: "教训",
  spec: "规格",
  proof: "证明",
  digest: "摘要",
  note: "笔记",
};

export interface WorkGlanceCounters {
  readonly review: number;
  readonly ready: number;
  readonly activeOrShaping: number;
  readonly conflictOrStale: number;
  readonly backpressured: boolean;
  readonly pendingReviews: number;
  readonly maxPendingReviews: number;
}

export function computeDigestCounters(
  digest: WorkDigestResponse | undefined,
  works: readonly WorkRecordDto[],
  cardsByWorkId: Readonly<Record<string, WorkGlassBoxCardDto>>,
): WorkGlanceCounters {
  if (digest) {
    const conflictIds = new Set(digest.conflictCards.map((c) => c.workId));
    for (const staleId of digest.staleWorkIds) conflictIds.add(staleId);
    return {
      review: digest.counts.review,
      ready: digest.counts.ready,
      activeOrShaping: digest.counts.active + digest.counts.shaping,
      conflictOrStale: Math.max(conflictIds.size, digest.counts.blocked),
      backpressured: digest.backpressure.backpressured,
      pendingReviews: digest.backpressure.pendingReviews,
      maxPendingReviews: digest.backpressure.maxPendingReviews,
    };
  }
  let review = 0;
  let ready = 0;
  let activeOrShaping = 0;
  let conflictOrStale = 0;
  for (const w of works) {
    if (w.status === "review") review += 1;
    else if (w.status === "ready") ready += 1;
    else if (w.status === "active" || w.status === "shaping") activeOrShaping += 1;
    const isConflict = cardsByWorkId[w.id]?.kind === "conflict";
    if (w.status === "blocked" || w.traits.stale === true || isConflict) {
      conflictOrStale += 1;
    }
  }
  return {
    review,
    ready,
    activeOrShaping,
    conflictOrStale,
    backpressured: review >= 6,
    pendingReviews: review,
    maxPendingReviews: 6,
  };
}

export function isWorkTerminal(status: WorkStatus): boolean {
  return status === "done" || status === "superseded" || status === "composted";
}

function workAttentionRank(
  work: WorkRecordDto,
  card: WorkGlassBoxCardDto | undefined,
): number {
  if (card?.kind === "conflict" || card?.attentionLevel === "L3") return 0;
  if (work.status === "review" || card?.kind === "review") return 1;
  if (work.status === "blocked") return 2;
  if (work.status === "active") return 3;
  if (work.status === "ready") return 4;
  if (work.status === "shaping") return 5;
  if (work.status === "done") return 6;
  if (work.status === "composted") return 7;
  return 8;
}

export function filterWorksByLens(
  works: readonly WorkRecordDto[],
  cardsByWorkId: Readonly<Record<string, WorkGlassBoxCardDto>>,
  lens: WorkLensFilter,
  query = "",
): WorkRecordDto[] {
  const needle = query.trim().toLowerCase();
  const filtered = works.filter((w) => {
    const card = cardsByWorkId[w.id];
    const isConflict = card?.kind === "conflict";
    const isStale = w.traits.stale === true;

    let matchLens = true;
    switch (lens) {
      case "all":
        matchLens = !isWorkTerminal(w.status);
        break;
      case "attention":
        matchLens =
          w.status === "review" ||
          w.status === "blocked" ||
          isConflict ||
          isStale;
        break;
      case "ready":
        matchLens = w.status === "ready";
        break;
      case "once":
        matchLens = w.cadence === "once" && !isWorkTerminal(w.status);
        break;
      case "decaying":
        matchLens = w.cadence === "decaying" && w.status !== "composted" && w.status !== "superseded";
        break;
      case "recurring":
        matchLens = w.cadence === "recurring" && w.status !== "composted" && w.status !== "superseded";
        break;
      case "evolution":
        matchLens =
          isEvolutionMetaWork(w) &&
          w.status !== "composted" &&
          w.status !== "superseded";
        break;
      case "composted":
        matchLens = isWorkTerminal(w.status);
        break;
    }

    if (!matchLens) return false;
    if (!needle) return true;

    const hay = [
      w.id,
      w.title,
      w.summary,
      w.livingSpec,
      w.projectKey ?? "",
      card?.l1.deltaLine ?? "",
      card?.l2.rationale ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return hay.includes(needle);
  });

  return filtered.sort((a, b) => {
    const rankDiff =
      workAttentionRank(a, cardsByWorkId[a.id]) -
      workAttentionRank(b, cardsByWorkId[b.id]);
    if (rankDiff !== 0) return rankDiff;
    if (lens === "ready") {
      const scoreDiff = b.priorityScore - a.priorityScore;
      if (scoreDiff !== 0) return scoreDiff;
    }
    return b.updatedAt.localeCompare(a.updatedAt);
  });
}

export function computeWorkAttentionBadge(
  workByNode: Readonly<Record<string, WorkHostSnapshotState>> | undefined,
): number {
  if (!workByNode) return 0;
  let total = 0;
  for (const hostState of Object.values(workByNode)) {
    if (hostState.status !== "ready" || !hostState.digest) continue;
    total +=
      hostState.digest.conflictCards.length +
      hostState.digest.pendingReviewCards.length;
  }
  return total;
}

export function formatRelativeIso(iso: string | undefined, nowMs = Date.now()): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 14) return `${diffDay} 天前`;
  return iso.slice(5, 10);
}

export function formatFsrsSummary(
  cadenceState: Readonly<Record<string, unknown>>,
): string {
  const parts: string[] = [];
  if (
    typeof cadenceState.stabilityDays === "number" &&
    Number.isFinite(cadenceState.stabilityDays)
  ) {
    parts.push(`稳定度 ${cadenceState.stabilityDays.toFixed(1)} 天`);
  }
  const rawReviews =
    typeof cadenceState.reviewCount === "number" &&
    Number.isFinite(cadenceState.reviewCount)
      ? cadenceState.reviewCount
      : typeof cadenceState.reps === "number" &&
          Number.isFinite(cadenceState.reps)
        ? cadenceState.reps
        : undefined;
  if (rawReviews !== undefined) {
    parts.push(`已复习 ${Math.max(0, Math.trunc(rawReviews))} 次`);
  }
  if (
    typeof cadenceState.lapses === "number" &&
    Number.isFinite(cadenceState.lapses) &&
    cadenceState.lapses > 0
  ) {
    parts.push(`遗忘 ${Math.trunc(cadenceState.lapses)} 次`);
  }
  return parts.join(" · ");
}

export function buildFrictionChecklist(
  action: WorkActionType,
  card: WorkGlassBoxCardDto | undefined,
  explicitChecklist?: readonly string[],
): readonly string[] {
  if (explicitChecklist && explicitChecklist.length > 0) {
    return explicitChecklist;
  }
  const cardChecklist = card?.l1.actions.find(
    (a) =>
      (action === "approve" && a.id === "approve") ||
      (action === "compost" && a.id === "compost") ||
      (action === "supersede" && a.id === "supersede") ||
      (action === "resolve_conflict" && a.primary === true),
  )?.requiresChecklist;
  if (cardChecklist && cardChecklist.length > 0) {
    return cardChecklist;
  }
  if (action === "compost") {
    return [
      "已确认该事项不再推进，归档后仍保留关键经验可供后续参考",
      "已知晓关联中的后台任务将被停止（无法自动恢复）",
    ];
  }
  if (action === "supersede") {
    return [
      "已确认选定的新事项覆盖本项的核心目标或已明确变更边界",
      "已知晓本项将标记为已替换，关联下游会收到更新提醒",
    ];
  }
  if (action === "resolve_conflict") {
    return [
      "已对比分歧双方的决策依据与影响范围",
      "确认按所选方式解除暂停并同步更新事项状态",
    ];
  }
  return ["已复核该高危/不可逆操作的影响范围与验证依据"];
}

export function buildDeliverablesFromSemanticDiff(
  chunks: WorkGlassBoxCardDto["l2"]["semanticDiffChunks"],
): TurnDeliverable[] {
  const seen = new Set<string>();
  const out: TurnDeliverable[] = [];
  for (const chunk of chunks) {
    for (const file of chunk.files ?? []) {
      const trimmed = file.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push({
        path: trimmed,
        status: "modified",
        added: 0,
        removed: 0,
      });
    }
  }
  return out;
}
