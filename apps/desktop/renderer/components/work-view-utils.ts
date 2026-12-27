import type {
  TurnDeliverable,
  WorkActionType,
  WorkArtifactKind,
  WorkAutonomyLevel,
  WorkCadence,
  WorkFrictionClusterKind,
  WorkGlassBoxCardDto,
  WorkHostSnapshotState,
  WorkIsolationKind,
  WorkLiveExecutionState,
  WorkRecordDto,
  WorkRiskLevel,
  WorkStatus,
} from "../bridge/types";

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

/** Canonical 5-step mainline stages matching the 8-state machine. */
export const WORK_MAINLINE_STAGES = [
  "shaping",
  "ready",
  "active",
  "review",
  "done",
] as const;

export type WorkMainlineStage = (typeof WORK_MAINLINE_STAGES)[number];

export const WORK_STAGE_SHORT_LABEL: Readonly<Record<WorkMainlineStage, string>> = {
  shaping: "立项",
  ready: "就绪",
  active: "执行",
  review: "验收",
  done: "完成",
};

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

export const WORK_AUTONOMY_LABEL: Readonly<Record<WorkAutonomyLevel, string>> = {
  off: "手动",
  observe: "观察",
  auto: "自动推进",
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
  review: "审查",
  media: "媒体",
};

/** Provenance labels for both protocol WorkEdgeSource values and machine-rule aliases. */
export const WORK_EDGE_SOURCE_LABEL: Readonly<Record<string, string>> = {
  human: "人工建立",
  planner: "自动拆解",
  planner_decompose: "自动拆解",
  intake: "入库推断",
  intake_infer: "入库推断",
  hotspot: "同仓文件串行",
  file_overlap: "同仓文件串行",
  runtime: "运行期发现",
  runtime_discovery: "运行期发现",
  discovered_from: "衍生发现",
  supersede: "方案替代",
  anchor_reconcile: "依据核对",
  system: "系统自动",
};

export function formatWorkEdgeSourceLabel(
  source: string | undefined | null,
): string {
  if (!source) return "";
  const key = source.trim().toLowerCase();
  return WORK_EDGE_SOURCE_LABEL[key] ?? source;
}

export const WORK_LIVE_EXECUTION_LABEL: Readonly<
  Record<WorkLiveExecutionState, string>
> = {
  idle: "空闲",
  queued: "排队中",
  running: "推进中",
  discussing: "讨论中",
  waiting_human: "等待人工",
  needs_input: "等待补充",
  auditing: "自动复核中",
  awaiting_human: "待验收",
  paused: "已暂停",
  stalled: "执行停滞",
  failed: "执行失败",
};

/** Binary media preview byte budget aligned with backend `MAX_BINARY_ARTIFACT_READ_BYTES`. */
export const MEDIA_ARTIFACT_PREVIEW_MAX_BYTES = 16 * 1024 * 1024;

export const WORK_ISOLATION_LABEL: Readonly<Record<WorkIsolationKind, string>> = {
  none: "原地目录",
  git_worktree: "隔离 Worktree",
  vcs_checkout: "隔离检出",
  copy_on_write: "写时复制隔离",
};

export const WORK_RUN_STATUS_LABEL: Readonly<Record<string, string>> = {
  queued: "排队中",
  running: "运行中",
  paused: "已暂停",
  parked: "已挂起",
  completed: "已完成",
  failed: "执行失败",
  cancelled: "已取消",
  rotated: "已交接",
};

export function formatWorkRunStatusLabel(
  status: string | undefined | null,
): string {
  if (!status) return "";
  const key = status.trim().toLowerCase();
  return WORK_RUN_STATUS_LABEL[key] ?? status;
}

export const WORK_ROLE_LABEL: Readonly<Record<string, string>> = {
  orchestrator: "编排主管",
  planner: "方案规划",
  worker: "执行代理",
  explorer: "只读探索",
  reviewer: "独立复核",
  "image-gen": "图像生成",
};

export function formatWorkRoleLabel(
  roleId: string | undefined | null,
): string {
  if (!roleId) return "";
  const key = roleId.trim().toLowerCase();
  return WORK_ROLE_LABEL[key] ?? roleId;
}

export function formatWorkExecutorLabel(
  executorId: string | undefined | null,
): string {
  if (!executorId) return "后台执行器";
  const trimmed = executorId.trim();
  if (!trimmed) return "后台执行器";
  const lower = trimmed.toLowerCase();
  if (WORK_ROLE_LABEL[lower]) return WORK_ROLE_LABEL[lower]!;
  if (
    lower.startsWith("ses_") ||
    lower.startsWith("s-") ||
    lower.startsWith("acp-") ||
    lower.startsWith("acp:")
  ) {
    return "关联执行会话";
  }
  if (lower.includes("dsh")) return "本地执行引擎";
  if (lower.includes("acp")) return "ACP 外部代理";
  if (lower.includes("hygiene")) return "周期巡检引擎";
  if (lower.includes("router") || lower.includes("autopilot")) {
    return "自动调度引擎";
  }
  return "后台执行器";
}

export function isWorkTerminal(status: WorkStatus): boolean {
  return status === "done" || status === "superseded" || status === "composted";
}

export function resolveMainlineStageIndex(status: WorkStatus): number {
  switch (status) {
    case "shaping":
      return 0;
    case "ready":
      return 1;
    case "active":
    case "blocked":
      return 2;
    case "review":
      return 3;
    case "done":
      return 4;
    case "superseded":
    case "composted":
      return -1;
  }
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
      (action === "redirect" && a.id === "redirect") ||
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
