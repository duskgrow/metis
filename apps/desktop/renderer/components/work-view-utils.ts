import {
  METIS_BUILTIN_ROLE_LABELS,
  formatMetisRoleLabel,
  resolveCanonicalRoleId,
  type MetisRoleLabelCatalog,
} from "@metis/protocol/roles";
import {
  parseWorkAwaitingLandingTrait,
  type WorkAwaitingInPlaceCommitTraitDto,
  type WorkInPlaceDisputeReason,
} from "@metis/protocol/work";
import { workspaceGitKey } from "../bridge/path-utils";
import type {
  DesktopSnapshot,
  SessionItem,
  TurnDeliverable,
  WorkActionType,
  WorkArtifactKind,
  WorkAutonomyLevel,
  WorkCadence,
  WorkExecutionLeaseDto,
  WorkFrictionClusterKind,
  WorkGlassBoxCardDto,
  WorkHostSnapshotState,
  WorkIsolationKind,
  WorkLiveExecutionState,
  WorkRecordDto,
  WorkRiskLevel,
  WorkStatus,
} from "../bridge/types";

/**
 * Structural role catalog entry compatible with full `MetisRoleSpec` and
 * lightweight role summaries. Never assumes a closed 5-role union.
 */
export interface WorkRoleCatalogItem {
  readonly id: string;
  readonly name?: string | null;
  readonly description?: string;
  readonly capabilities?: readonly string[];
  readonly permissions?: { readonly sandbox?: string };
  readonly runtime?: { readonly workRole?: string | null };
  readonly isDefault?: boolean;
  readonly source?: "builtin" | "user";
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
  "plan_review",
  "ready",
  "active",
  "blocked",
  "review",
  "done",
  "superseded",
  "composted",
];

/** Canonical 6-step mainline stages matching the 9-state machine. */
export const WORK_MAINLINE_STAGES = [
  "shaping",
  "plan_review",
  "ready",
  "active",
  "review",
  "done",
] as const;

export type WorkMainlineStage = (typeof WORK_MAINLINE_STAGES)[number];

export const WORK_STAGE_SHORT_LABEL: Readonly<Record<WorkMainlineStage, string>> = {
  shaping: "立项",
  plan_review: "评审",
  ready: "就绪",
  active: "执行",
  review: "验收",
  done: "完成",
};

/** Canonical Chinese Work status labels (single source of truth across Desktop). */
export const WORK_STATUS_LABEL: Readonly<Record<WorkStatus, string>> = {
  shaping: "立项",
  plan_review: "方案评审",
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
  off: "纯手动",
  observe: "人工把关",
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
  integrating: "正在合入主分支",
  awaiting_landing: "等待落盘合入",
  merge_conflict: "合入冲突待处理",
  paused: "已暂停",
  stalled: "执行停滞",
  failed: "执行失败",
};

export function formatWorkStopReasonLabel(
  reason: string | null | undefined,
): string | null {
  switch (reason) {
    case "host_draining_parked":
      return "服务重启已挂起";
    case "host_restart_interrupted":
      return "重启中断待继续";
    case "user_paused":
      return "人工已暂停";
    case "needs_input":
      return "等待补充输入";
    case "waiting_approval":
      return "等待人工审批";
    case "awaiting_landing":
      return "待主工作区落盘";
    case "merge_conflict":
      return "合入冲突";
    case "stalled":
      return "执行停滞";
    case "quota_exceeded":
      return "额度耗尽";
    case "blocked_external":
      return "外部阻塞";
    default:
      return null;
  }
}

/** Binary media preview byte budget aligned with backend `MAX_BINARY_ARTIFACT_READ_BYTES`. */
export const MEDIA_ARTIFACT_PREVIEW_MAX_BYTES = 16 * 1024 * 1024;

export const WORK_ISOLATION_LABEL: Readonly<Record<WorkIsolationKind, string>> = {
  none: "原地目录",
  git_worktree: "隔离 Worktree",
  vcs_checkout: "隔离检出",
  copy_on_write: "写时复制隔离",
};

export const WORK_IN_PLACE_DISPUTE_REASON_META: Readonly<
  Record<
    WorkInPlaceDisputeReason,
    { readonly label: string; readonly tone: "warn" | "danger" }
  >
> = {
  pre_existing_dirty: { label: "运行前已有改动", tone: "warn" },
  peer_work_overlap: { label: "跨事项同文件混改", tone: "warn" },
  post_run_drift: { label: "审阅期有新改动", tone: "warn" },
  hygiene_blocked: { label: "敏感内容拦截", tone: "danger" },
  unverified_shared_dirty: { label: "共享工作区待核实", tone: "warn" },
};

export function formatWorkInPlaceDisputeReason(
  reason: WorkInPlaceDisputeReason,
): { readonly label: string; readonly tone: "warn" | "danger" } {
  return (
    WORK_IN_PLACE_DISPUTE_REASON_META[reason] ?? {
      label: "待核实改动",
      tone: "warn",
    }
  );
}

/**
 * Resolve structured `in_place_commit` awaiting-landing state from `work.traits.awaitingLanding`.
 */
export function resolveWorkInPlaceAwaitingState(
  work: Pick<WorkRecordDto, "status" | "traits"> | null | undefined,
): WorkAwaitingInPlaceCommitTraitDto | null {
  if (!work || work.status !== "review") return null;
  const parsed = parseWorkAwaitingLandingTrait(work.traits?.awaitingLanding);
  return parsed?.mode === "in_place_commit" ? parsed : null;
}

/**
 * Synthesize an ASCII-safe Conventional Commit default message for `in_place` commit inputs.
 */
export function buildDefaultInPlaceCommitMessage(
  work: Pick<WorkRecordDto, "id" | "title" | "traits">,
): string {
  const fromTraits =
    typeof work.traits?.commitDraft === "string" &&
    work.traits.commitDraft.trim().length > 0
      ? work.traits.commitDraft.trim()
      : "";
  if (fromTraits) return fromTraits;
  const ascii = work.title
    .replace(/[^\x20-\x7e]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/\.+$/g, "")
    .trim()
    .slice(0, 56);
  if (ascii.length >= 4 && /[A-Za-z]{2}/.test(ascii)) {
    return `feat(work): ${ascii} (${work.id})`;
  }
  return `feat(work): complete work ${work.id}`;
}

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

/** Canonical built-in Chinese role fallback labels (SSOT from `@metis/protocol`). */
export const WORK_ROLE_LABEL: Readonly<Record<string, string>> =
  METIS_BUILTIN_ROLE_LABELS;

export function formatWorkRoleLabel(
  roleId: string | undefined | null,
  rolesCatalog?: MetisRoleLabelCatalog | null,
): string {
  return formatMetisRoleLabel(roleId, rolesCatalog);
}

function findRoleInCatalog(
  roleId: string | null | undefined,
  rolesCatalog?: readonly WorkRoleCatalogItem[] | null,
): WorkRoleCatalogItem | undefined {
  if (!roleId || !rolesCatalog || rolesCatalog.length === 0) return undefined;
  const trimmed = roleId.trim();
  if (!trimmed) return undefined;
  const direct = rolesCatalog.find((r) => r.id.trim() === trimmed);
  if (direct) return direct;
  const canonical = resolveCanonicalRoleId(trimmed);
  return rolesCatalog.find((r) => resolveCanonicalRoleId(r.id.trim()) === canonical);
}

/**
 * Extensible read-only role check driven by live role metadata first
 * (`permissions.sandbox === 'read-only'`, `runtime.workRole` in `plan|ask|audit`,
 * or capabilities lacking `fs.write`), falling back to built-in read-only IDs
 * (`planner | explorer | reviewer`) when the role catalog is unavailable.
 */
export function isReadOnlyRoleSpec(
  roleId: string | null | undefined,
  rolesCatalog?: readonly WorkRoleCatalogItem[] | null,
): boolean {
  const catalogRole = findRoleInCatalog(roleId, rolesCatalog);
  if (catalogRole) {
    if (catalogRole.permissions?.sandbox === "read-only") return true;
    const workRole = catalogRole.runtime?.workRole?.trim().toLowerCase();
    if (workRole === "plan" || workRole === "ask" || workRole === "audit") {
      return true;
    }
    if (
      Array.isArray(catalogRole.capabilities) &&
      catalogRole.capabilities.length > 0 &&
      !catalogRole.capabilities.includes("fs.write")
    ) {
      return true;
    }
    return false;
  }
  const canonical =
    typeof roleId === "string" && roleId.trim().length > 0
      ? resolveCanonicalRoleId(roleId.trim().toLowerCase())
      : "";
  return (
    canonical === "planner" ||
    canonical === "explorer" ||
    canonical === "reviewer"
  );
}

/**
 * Extensible read-only Work session check compatible with any built-in or
 * future custom role.
 */
export function isReadOnlyWorkSession(
  session:
    | {
        readonly roleId?: string | null;
        readonly permission?: string | null;
        readonly permissionMode?: string | null;
      }
    | null
    | undefined,
  rolesCatalog?: readonly WorkRoleCatalogItem[] | null,
): boolean {
  if (!session) return false;
  if (typeof session.roleId === "string" && session.roleId.trim().length > 0) {
    return isReadOnlyRoleSpec(session.roleId, rolesCatalog);
  }
  return session.permissionMode === "plan" || session.permission === "plan";
}

export function isWriteCapableWorkSession(
  session:
    | {
        readonly roleId?: string | null;
        readonly permission?: string | null;
        readonly permissionMode?: string | null;
      }
    | null
    | undefined,
  rolesCatalog?: readonly WorkRoleCatalogItem[] | null,
): boolean {
  return Boolean(session) && !isReadOnlyWorkSession(session, rolesCatalog);
}

/**
 * Resolve the recommended default role ID when creating a new conversation on a Work item.
 */
export function resolveRecommendedRoleIdForWork(
  work: Pick<WorkRecordDto, "status" | "traits"> | null | undefined,
  rolesCatalog?: readonly WorkRoleCatalogItem[] | null,
): string {
  if (work?.status === "shaping" || work?.status === "plan_review") {
    return "planner";
  }
  if (work?.status === "active" && work.traits?.researchOnly === true) {
    return "explorer";
  }
  if (rolesCatalog && rolesCatalog.length > 0) {
    if (rolesCatalog.some((r) => r.id === "orchestrator")) {
      return "orchestrator";
    }
    const defaultRole = rolesCatalog.find((r) => r.isDefault);
    if (defaultRole) return defaultRole.id;
  }
  return "orchestrator";
}

const DEFAULT_FALLBACK_ROLE_CATALOG: readonly WorkRoleCatalogItem[] = [
  {
    id: "orchestrator",
    name: METIS_BUILTIN_ROLE_LABELS.orchestrator,
    description: "默认任务主控与工程编排角色，支持读写工作区与委派子代理",
    capabilities: ["fs.read", "fs.write", "terminal.exec", "search.code"],
    permissions: { sandbox: "workspace-write" },
    isDefault: true,
    source: "builtin",
  },
  {
    id: "planner",
    name: METIS_BUILTIN_ROLE_LABELS.planner,
    description: "立项与架构规划角色，先调研再输出可执行方案与验收标准",
    capabilities: ["fs.read", "search.code"],
    permissions: { sandbox: "read-only" },
    runtime: { workRole: "plan" },
    source: "builtin",
  },
  {
    id: "explorer",
    name: METIS_BUILTIN_ROLE_LABELS.explorer,
    description: "严格只读调研专员，并行检索代码与文档并产出证据报告",
    capabilities: ["fs.read", "search.code"],
    permissions: { sandbox: "read-only" },
    runtime: { workRole: "ask" },
    source: "builtin",
  },
  {
    id: "worker",
    name: METIS_BUILTIN_ROLE_LABELS.worker,
    description: "单目标执行与验证子代理，专注局部实现与测试",
    capabilities: ["fs.read", "fs.write", "terminal.exec", "search.code"],
    permissions: { sandbox: "workspace-write" },
    source: "builtin",
  },
  {
    id: "reviewer",
    name: METIS_BUILTIN_ROLE_LABELS.reviewer,
    description: "独立只读对抗审查顾问，对照验收标准与变更证据出具结论",
    capabilities: ["fs.read", "search.code"],
    permissions: { sandbox: "read-only" },
    runtime: { workRole: "audit" },
    source: "builtin",
  },
];

/**
 * List all selectable non-internal roles from a live node role catalog
 * (preserving every built-in override and user-defined custom role).
 */
export function listSelectableWorkRoles(
  rolesCatalog?: readonly WorkRoleCatalogItem[] | null,
): readonly WorkRoleCatalogItem[] {
  if (rolesCatalog && rolesCatalog.length > 0) {
    const filtered = rolesCatalog.filter((role) => {
      const id = role.id.trim().toLowerCase();
      if (!id) return false;
      if (id === "sidecar" || id.startsWith("_") || id.startsWith("internal:")) {
        return false;
      }
      return true;
    });
    if (filtered.length > 0) return filtered;
  }
  return DEFAULT_FALLBACK_ROLE_CATALOG;
}

export function formatWorkExecutorLabel(
  executorId: string | undefined | null,
  rolesCatalog?: MetisRoleLabelCatalog | null,
): string {
  if (!executorId) return "后台执行器";
  const trimmed = executorId.trim();
  if (!trimmed) return "后台执行器";
  const lower = trimmed.toLowerCase();
  const canonical = resolveCanonicalRoleId(lower);
  if (Object.prototype.hasOwnProperty.call(METIS_BUILTIN_ROLE_LABELS, canonical)) {
    return formatMetisRoleLabel(canonical, rolesCatalog);
  }
  if (rolesCatalog) {
    const resolved = formatMetisRoleLabel(trimmed, rolesCatalog);
    if (resolved && resolved !== trimmed) return resolved;
  }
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
    case "plan_review":
      return 1;
    case "ready":
      return 2;
    case "active":
    case "blocked":
      return 3;
    case "review":
      return 4;
    case "done":
      return 5;
    case "superseded":
    case "composted":
      return -1;
  }
}

/**
 * Default isolation toggle state for Git repos (D3):
 * enabled (`true`, isolated managed Git Worktree) unless explicitly opted out via
 * `traits.preferredIsolation === 'in_place'` or workspace lacks isolated checkout.
 */
export function resolveDefaultIsolateChecked(
  work: Pick<WorkRecordDto, "traits"> | null | undefined,
  supportsIsolatedCheckout: boolean,
): boolean {
  if (!supportsIsolatedCheckout) return false;
  return work?.traits?.preferredIsolation !== "in_place";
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
      ((action === "approve" || action === "land_integration") &&
        (a.id === "approve" || a.primary === true)) ||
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

export interface WorkWorktreeContext {
  readonly branchName: string;
  readonly worktreePath: string;
  readonly repoRoot?: string;
  readonly isManaged?: boolean;
  readonly pathExists?: boolean;
  readonly dirtyCount?: number;
  readonly leaseStatus?: string;
}

function normalizePathForMatch(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/\/+$/u, "");
}

/**
 * Resolve first-class Git Worktree metadata linked to a Work item from its
 * leases, bound sessions, and snapshot git/worktree caches.
 */
export function resolveWorkWorktreeContext(params: {
  readonly nodeId: string;
  readonly work: WorkRecordDto;
  readonly leases?: readonly WorkExecutionLeaseDto[];
  readonly boundSessions?: readonly SessionItem[];
  readonly gitStatusByCwd?: DesktopSnapshot["gitStatusByCwd"];
  readonly worktreesByRepo?: DesktopSnapshot["worktreesByRepo"];
}): WorkWorktreeContext | null {
  const { nodeId, work, leases, boundSessions, gitStatusByCwd, worktreesByRepo } =
    params;

  const findWorktreeEntry = (targetPath: string) => {
    const norm = normalizePathForMatch(targetPath);
    if (!norm || !worktreesByRepo) return null;
    for (const [key, bucket] of Object.entries(worktreesByRepo)) {
      if (nodeId && !key.startsWith(`${nodeId}::`)) continue;
      const hit = bucket.worktrees.find(
        (wt) => normalizePathForMatch(wt.path) === norm,
      );
      if (hit) {
        return {
          entry: hit,
          repoRoot: bucket.repoRoot,
        };
      }
    }
    return null;
  };

  const allLeases = leases ?? work.activeLeases ?? [];
  const wtLease =
    allLeases.find(
      (l) => l.status === "active" && l.isolationKind === "git_worktree",
    ) ?? allLeases.find((l) => l.isolationKind === "git_worktree");

  if (wtLease && wtLease.checkoutPath.trim()) {
    const wtPath = wtLease.checkoutPath.trim();
    const gitStatus = gitStatusByCwd?.[workspaceGitKey(nodeId, wtPath)];
    const wtHit = findWorktreeEntry(wtPath);
    const branchName =
      wtLease.refName?.trim() ||
      wtHit?.entry.branch?.trim() ||
      gitStatus?.branch?.trim() ||
      wtPath.split(/[\\/]/).filter(Boolean).pop() ||
      "worktree";
    return {
      branchName,
      worktreePath: wtPath,
      ...(wtHit?.repoRoot ?? gitStatus?.mainRepoRoot ?? gitStatus?.repoRoot
        ? {
            repoRoot:
              wtHit?.repoRoot ?? gitStatus?.mainRepoRoot ?? gitStatus?.repoRoot,
          }
        : {}),
      ...(wtHit?.entry.isManaged !== undefined
        ? { isManaged: wtHit.entry.isManaged }
        : { isManaged: true }),
      ...(gitStatus?.pathExists !== undefined
        ? { pathExists: gitStatus.pathExists }
        : {}),
      ...(gitStatus?.dirtyCount !== undefined
        ? { dirtyCount: gitStatus.dirtyCount }
        : {}),
      leaseStatus: wtLease.status,
    };
  }

  for (const s of boundSessions ?? []) {
    const cwd = s.cwd?.trim();
    if (!cwd) continue;
    const wtHit = findWorktreeEntry(cwd);
    const gitStatus = gitStatusByCwd?.[workspaceGitKey(nodeId, cwd)];
    const isLinkedWorktree =
      (wtHit && !wtHit.entry.isMain) || gitStatus?.isWorktree === true;
    if (!isLinkedWorktree) continue;
    const branchName =
      wtHit?.entry.branch?.trim() ||
      gitStatus?.branch?.trim() ||
      s.branch?.trim() ||
      cwd.split(/[\\/]/).filter(Boolean).pop() ||
      "worktree";
    return {
      branchName,
      worktreePath: cwd,
      ...(wtHit?.repoRoot ?? gitStatus?.mainRepoRoot ?? gitStatus?.repoRoot
        ? {
            repoRoot:
              wtHit?.repoRoot ?? gitStatus?.mainRepoRoot ?? gitStatus?.repoRoot,
          }
        : {}),
      ...(wtHit?.entry.isManaged !== undefined
        ? { isManaged: wtHit.entry.isManaged }
        : {}),
      ...(gitStatus?.pathExists !== undefined
        ? { pathExists: gitStatus.pathExists }
        : {}),
      ...(gitStatus?.dirtyCount !== undefined
        ? { dirtyCount: gitStatus.dirtyCount }
        : {}),
    };
  }

  return null;
}

export type WorkIntegrationConflictKind =
  | "contract_drift_failed"
  | "merge_conflict"
  | "fast_forward_failed";

export interface WorkIntegrationConflictInfo {
  readonly kind: WorkIntegrationConflictKind;
  readonly targetBranch?: string;
  readonly conflictPaths: readonly string[];
  readonly driftPaths: readonly string[];
  readonly reason?: string;
  readonly stderr?: string;
  readonly summary?: string;
  readonly attempts?: number;
}

/**
 * Parse and classify `traits.integrationConflict` / `liveExecution.state === 'merge_conflict'`
 * so Desktop surfaces distinguish shared contract drift verification failures from actual
 * Git merge conflicts and fast-forward landing errors.
 */
export function resolveWorkIntegrationConflictInfo(
  work: Pick<WorkRecordDto, "status" | "traits" | "liveExecution"> | null | undefined,
): WorkIntegrationConflictInfo | null {
  if (!work) return null;
  const raw =
    work.traits?.integrationConflict &&
    typeof work.traits.integrationConflict === "object" &&
    !Array.isArray(work.traits.integrationConflict)
      ? (work.traits.integrationConflict as Record<string, unknown>)
      : null;

  const isLiveConflict = work.liveExecution?.state === "merge_conflict";
  if (!raw && !(work.status === "review" && isLiveConflict)) {
    return null;
  }

  const targetBranch =
    typeof raw?.targetBranch === "string" && raw.targetBranch.trim().length > 0
      ? raw.targetBranch.trim()
      : undefined;
  const conflictPaths = Array.isArray(raw?.conflictPaths)
    ? raw.conflictPaths.filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      )
    : [];
  const driftPaths = Array.isArray(raw?.driftPaths)
    ? raw.driftPaths.filter(
        (item): item is string => typeof item === "string" && item.trim().length > 0,
      )
    : [];
  const reason =
    typeof raw?.reason === "string" && raw.reason.trim().length > 0
      ? raw.reason.trim()
      : undefined;
  const stderr =
    typeof raw?.stderr === "string" && raw.stderr.trim().length > 0
      ? raw.stderr.trim()
      : undefined;
  const summary =
    typeof raw?.summary === "string" && raw.summary.trim().length > 0
      ? raw.summary.trim()
      : typeof work.liveExecution?.summary === "string" &&
          work.liveExecution.summary.trim().length > 0
        ? work.liveExecution.summary.trim()
        : undefined;
  const attempts =
    typeof raw?.attempts === "number" && Number.isFinite(raw.attempts)
      ? Math.max(0, Math.trunc(raw.attempts))
      : undefined;

  let kind: WorkIntegrationConflictKind;
  if (
    reason === "contract_drift_failed" ||
    (conflictPaths.length === 0 && driftPaths.length > 0 && reason !== "merge_conflict")
  ) {
    kind = "contract_drift_failed";
  } else if (conflictPaths.length > 0) {
    kind = "merge_conflict";
  } else if (reason === "merge_conflict") {
    kind = "fast_forward_failed";
  } else {
    kind = "merge_conflict";
  }

  return {
    kind,
    ...(targetBranch ? { targetBranch } : {}),
    conflictPaths,
    driftPaths,
    ...(reason ? { reason } : {}),
    ...(stderr ? { stderr } : {}),
    ...(summary ? { summary } : {}),
    ...(attempts !== undefined ? { attempts } : {}),
  };
}
