import { readCycle } from "./cycle.js";
import { gitIntegrationBranch, pathWithin, projectKey } from "./git.js";
import { readItems, type Vocabulary } from "./item.js";
import { readReceipts, receiptCurrent, receiptStanding } from "./receipts.js";
import { readRuntime, runtimeDirectory } from "./runtime.js";
import { readConfig, readProject } from "./store.js";
import type {
  Checkpoint,
  Cycle,
  CycleView,
  Decision,
  EvaluateOptions,
  Gate,
  Inbox,
  ItemView,
  Phase,
  Receipt,
  RuntimeView,
  Submission,
  Summary,
  WorkItem,
  WorkState,
} from "./types.js";

const DECISIONS: readonly Decision[] = [
  "proposed",
  "accepted",
  "deferred",
  "dropped",
];
const PHASES: readonly Phase[] = [
  "proposed",
  "accepted",
  "deferred",
  "dropped",
  "ready",
  "blocked",
  "claimed",
  "checkpointed",
  "submitted",
  "rejected",
  "verified",
  "done",
  "needs-recheck",
];

function zeroCounts<T extends string>(keys: readonly T[]): Record<T, number> {
  return Object.fromEntries(keys.map((key) => [key, 0])) as Record<T, number>;
}

function checkState(
  root: string,
  item: WorkItem,
  receipt: Receipt | null,
  integration: string | null,
): ItemView["checkState"] {
  if (receipt !== null && receiptCurrent(root, item, receipt, integration)) {
    return "pass";
  }
  const check = item.check;
  if (check === undefined) return "none";
  return check.kind === "demo" ? "demo" : "unrun";
}

/**
 * The budget gate is cumulative: one over-budget checkpoint in the claim is
 * enough. Taking only the latest one would let a three-line edit clear a gate
 * that was already crossed.
 */
function gateOf(runtime: RuntimeView, id: string, claim: ItemView["claim"]): Gate {
  const all = runtime.checkpoints[id] ?? [];
  const relevant: readonly Checkpoint[] = claim !== null && !claim.expired
    ? all.filter((checkpoint) => checkpoint.at >= claim.startedAt)
    : all;
  const latest = relevant.at(-1) ?? null;
  if (relevant.length === 0) {
    return { over: false, reason: "no-checkpoint", latest };
  }
  const over = relevant.find((checkpoint) => checkpoint.over) ?? null;
  if (over !== null) {
    return { over: true, reason: over.overReason ?? "files", latest };
  }
  return { over: false, reason: "within-budget", latest };
}

export function evaluateItems(
  root: string,
  items: readonly WorkItem[],
  runtime: RuntimeView,
  receipts: ReadonlyMap<string, Receipt>,
  integration: string | null,
): ItemView[] {
  const byId = new Map(items.map((item) => [item.id, item]));
  const memo = new Map<
    string,
    { phase: Phase; blockedBy: readonly string[] }
  >();

  const resolvePhase = (
    item: WorkItem,
    stack: readonly string[],
  ): { phase: Phase; blockedBy: readonly string[] } => {
    const cached = memo.get(item.id);
    if (cached !== undefined) return cached;
    if (item.decision !== "accepted") {
      const value = {
        phase: item.decision,
        blockedBy: [] as readonly string[],
      };
      memo.set(item.id, value);
      return value;
    }

    const receipt = receipts.get(item.id) ?? null;
    if (receipt !== null && receiptCurrent(root, item, receipt, integration)) {
      const value = {
        phase: "done" as const,
        blockedBy: [] as readonly string[],
      };
      memo.set(item.id, value);
      return value;
    }

    const blockedBy: string[] = [];
    for (const dependency of item.dependsOn) {
      if (stack.includes(dependency)) {
        blockedBy.push(dependency);
        continue;
      }
      const target = byId.get(dependency);
      if (target === undefined) {
        blockedBy.push(dependency);
        continue;
      }
      const resolved = resolvePhase(target, [...stack, item.id]);
      if (resolved.phase !== "done") blockedBy.push(dependency);
    }
    if (blockedBy.length > 0) {
      const value = { phase: "blocked" as const, blockedBy };
      memo.set(item.id, value);
      return value;
    }

    const claim = runtime.claims[item.id];
    const submission = runtime.submissions[item.id] ?? null;

    // A receipt that no longer matches the current check cannot stand for a
    // pass, even if the runner once said yes.
    if (receipt !== null) {
      const value = {
        phase: receiptStanding(root, item, receipt, integration) === "verified"
          ? ("verified" as const)
          : ("needs-recheck" as const),
        blockedBy: [] as readonly string[],
      };
      memo.set(item.id, value);
      return value;
    }

    if (submission !== null) {
      const value = {
        phase: (submission.rejected === null
          ? "submitted"
          : "rejected") as Phase,
        blockedBy: [] as readonly string[],
      };
      memo.set(item.id, value);
      return value;
    }

    if (claim !== undefined && !claim.expired) {
      const checkpoints = (runtime.checkpoints[item.id] ?? []).filter(
        (checkpoint) => checkpoint.at >= claim.startedAt,
      );
      const value = {
        phase: (checkpoints.length > 0
          ? "checkpointed"
          : "claimed") as Phase,
        blockedBy: [] as readonly string[],
      };
      memo.set(item.id, value);
      return value;
    }

    const value = {
      phase: "ready" as const,
      blockedBy: [] as readonly string[],
    };
    memo.set(item.id, value);
    return value;
  };

  return items.map((item) => {
    const resolved = resolvePhase(item, []);
    const claim = runtime.claims[item.id] ?? null;
    return {
      item,
      phase: resolved.phase,
      blockedBy: resolved.blockedBy,
      receipt: receipts.get(item.id) ?? null,
      checkState: checkState(
        root,
        item,
        receipts.get(item.id) ?? null,
        integration,
      ),
      claim,
      submission: runtime.submissions[item.id] ?? null,
      gate: gateOf(runtime, item.id, claim),
    };
  });
}

function cycleViewOf(
  cycle: Cycle | null,
  views: readonly ItemView[],
): CycleView {
  if (cycle === null) {
    return { cycle: null, done: [], blocked: [], remaining: [] };
  }
  const byId = new Map(views.map((view) => [view.item.id, view]));
  const done: string[] = [];
  const blocked: string[] = [];
  const remaining: string[] = [];
  for (const id of cycle.ids) {
    const view = byId.get(id);
    if (view === undefined) blocked.push(id);
    else if (view.phase === "done") done.push(id);
    else if (view.phase === "blocked") blocked.push(id);
    else remaining.push(id);
  }
  return { cycle, done, blocked, remaining };
}

function summarize(views: readonly ItemView[], cycle: CycleView): Summary {
  const byDecision = zeroCounts(DECISIONS);
  const byPhase = zeroCounts(PHASES);
  for (const view of views) {
    byDecision[view.item.decision] += 1;
    byPhase[view.phase] += 1;
  }
  return {
    total: views.length,
    byDecision,
    byPhase,
    cycleDone: cycle.done.length,
    cycleTotal: cycle.cycle?.ids.length ?? 0,
  };
}

export function integrationBranchOf(
  root: string,
  options: EvaluateOptions = {},
): string | null {
  const project = readProject(root, options.storeRoot);
  return gitIntegrationBranch(root, project?.integration);
}

export function evaluate(
  root: string,
  options: EvaluateOptions = {},
): WorkState {
  const config = readConfig(root, options.storeRoot);
  const vocabulary: Vocabulary = {
    areas: config.areas,
    severities: config.severities,
  };
  const items = readItems(root, options.storeRoot, vocabulary);
  const cycle = readCycle(root, options.storeRoot);
  const runtime = readRuntime(root, options);
  const receipts = readReceipts(
    root,
    items.map((item) => item.id),
    options.storeRoot,
  );
  const integration = integrationBranchOf(root, options);
  const views = evaluateItems(root, items, runtime, receipts, integration);
  const cycleView = cycleViewOf(cycle, views);
  return {
    root,
    store: runtimeDirectory(root, options.storeRoot),
    projectKey: projectKey(root),
    integration,
    severityOrder: config.severities,
    cycle: cycleView,
    items: views,
    summary: summarize(views, cycleView),
    claims: runtime.claims,
    checkpoints: runtime.checkpoints,
  };
}

function daysSince(date: string, now: Date): number {
  const then = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(then)) return 0;
  return Math.floor((now.getTime() - then) / 86_400_000);
}

function isBlockingDependency(
  view: ItemView,
  views: readonly ItemView[],
): boolean {
  if (view.item.decision !== "proposed") return false;
  return views.some(
    (candidate) =>
      candidate.item.decision === "accepted"
      && candidate.phase !== "done"
      && candidate.item.dependsOn.includes(view.item.id),
  );
}

function bySeverity(
  view: ItemView,
  order: readonly string[],
): number {
  const severity = view.item.severity;
  if (severity === undefined) return order.length;
  const index = order.indexOf(severity);
  return index < 0 ? order.length : index;
}

export function inbox(state: WorkState, options: { now?: Date } = {}): Inbox {
  const now = options.now ?? new Date();
  const order = state.severityOrder;
  const views = [...state.items];
  const decide = views
    .filter(
      (view) =>
        view.item.decision === "proposed"
        && (isBlockingDependency(view, views) || bySeverity(view, order) <= 1),
    )
    .sort((left, right) => {
      const a = bySeverity(left, order);
      const b = bySeverity(right, order);
      return a !== b ? a - b : left.item.id.localeCompare(right.item.id);
    });
  const decideIds = new Set(decide.map((view) => view.item.id));
  const active = views.filter(
    (view) =>
      view.item.decision === "accepted"
      && (view.phase === "ready"
        || view.phase === "claimed"
        || view.phase === "checkpointed"
        || view.phase === "submitted"
        || view.phase === "rejected"
        || view.phase === "verified"
        || view.phase === "needs-recheck"),
  );
  const done = views.filter((view) => view.phase === "done");
  const blocking = views.filter((view) => view.phase === "blocked");
  const later = views.filter(
    (view) => view.item.decision === "proposed" && !decideIds.has(view.item.id),
  );
  const stale = views.filter(
    (view) =>
      view.item.decision === "proposed"
      && daysSince(view.item.opened, now) > 30,
  );

  return {
    decide,
    blocking,
    active,
    done,
    later,
    stale,
    cycle: state.cycle,
  };
}

export function instruction(view: ItemView): string {
  switch (view.phase) {
    case "proposed":
    case "deferred":
    case "dropped":
      return "未接受。不要开始实现；需要负责人先把它改成 accepted。";
    case "blocked":
      return `被 ${view.blockedBy.join(", ")} 阻塞；先完成依赖，不要开始。`;
    case "done":
      return `已完成（回执 commit ${view.receipt?.commit.slice(0, 12) ?? "?"}）；不要重复实现。`;
    case "needs-recheck":
      return "回执已过期（invalidates 变更或 check 改动）；重新 submit。";
    case "claimed":
      return view.claim === null
        ? "先 claim，再一次一个 checkpoint。"
        : `已被 ${view.claim.actor} 认领；一次一个 checkpoint，做完 submit 并交 packet。`;
    case "checkpointed":
      return "checkpoint 已记录；工作树干净后 submit，交给 runner。";
    case "submitted":
      return "已提交，等待 runner；不要重复修改。";
    case "rejected":
      return `runner 打回（attempt ${view.submission?.attempt ?? "?"}）：${
        view.submission?.detail?.split("\n")[0] ?? "见输出"
      }；修复后重新 submit。`;
    case "verified":
      return "runner 已通过；等待合并到集成分支后转为 done。";
    case "ready":
      return "先 claim，再一次一个 checkpoint；做完 submit 并交 packet。";
    case "accepted":
      return "accepted；等待派发。";
  }
}

export function cardView(view: ItemView): {
  readonly id: string;
  readonly title: string;
  readonly area: string;
  readonly severity: string | null;
  readonly decision: Decision;
  readonly phase: Phase;
  readonly owner: string;
  readonly exit: string | null;
  readonly check: WorkItem["check"] | null;
  readonly evidence: readonly string[];
  readonly writes: readonly string[];
  readonly invalidates: readonly string[];
  readonly dependsOn: readonly string[];
  readonly blockedBy: readonly string[];
  readonly reviewFiles: number | null;
  readonly reviewLines: number | null;
  readonly receipt: Receipt | null;
  readonly submission: Submission | null;
  readonly gate: Gate;
  readonly instruction: string;
} {
  return {
    id: view.item.id,
    title: view.item.title,
    area: view.item.area,
    severity: view.item.severity ?? null,
    decision: view.item.decision,
    phase: view.phase,
    owner: view.item.owner,
    exit: view.item.exit ?? null,
    check: view.item.check ?? null,
    evidence: view.item.evidence,
    writes: view.item.writes,
    invalidates: view.item.invalidates,
    dependsOn: view.item.dependsOn,
    blockedBy: view.blockedBy,
    reviewFiles: view.item.reviewFiles ?? null,
    reviewLines: view.item.reviewLines ?? null,
    receipt: view.receipt,
    submission: view.submission,
    gate: view.gate,
    instruction: instruction(view),
  };
}

/** True when every changed path is inside the item's write set. */
export function withinWrites(
  item: WorkItem,
  paths: readonly string[],
): boolean {
  if (item.writes.length === 0) return true;
  return paths.every((path) => pathWithin(path, item.writes));
}
