import type { SessionItem } from "../bridge/types";

export interface SubagentSummary {
  readonly total: number;
  readonly runningCount: number;
  readonly attentionCount: number;
  readonly errorCount: number;
  readonly busyCount: number;
  readonly unreadCount: number;
  readonly latestUpdatedAtMs: number;
  readonly descendantIds: ReadonlySet<string>;
  readonly hasActiveDescendant: (
    activeSessionId: string | null | undefined,
  ) => boolean;
}

export interface BuildSubagentForestOptions {
  readonly sessionErrorsBySession?: Readonly<Record<string, string>>;
  readonly errorSessionIds?: ReadonlySet<string>;
}

export type SubagentChildPriorityTier =
  | "attention"
  | "running"
  | "error"
  | "settled";

export const DEFAULT_SUBAGENT_PEEK_LIMIT = 3;

export interface VisibleSubagentChildrenSelection {
  readonly visibleChildren: readonly SessionItem[];
  readonly hiddenCount: number;
  readonly isPeekMode: boolean;
}

export interface SubagentForest {
  /** Top-level sessions: non-subagents plus orphan/cycle-broken subagents */
  readonly rootSessions: readonly SessionItem[];
  /** Direct attached subagent children indexed by parent session ID (priority-sorted) */
  readonly childrenByParent: ReadonlyMap<string, readonly SessionItem[]>;
  /** Resolved parent session ID for each attached subagent */
  readonly parentByChild: ReadonlyMap<string, string>;
  /** All sessions in this forest indexed by ID */
  readonly sessionById: ReadonlyMap<string, SessionItem>;
  /** Aggregated descendant summary for every session that has >= 1 attached child */
  readonly summaryByParent: ReadonlyMap<string, SubagentSummary>;
  /** Session IDs currently classified in a failed / error state */
  readonly errorSessionIds: ReadonlySet<string>;
}

export interface FilteredSubagentForest {
  readonly forest: SubagentForest;
  /** Parent session IDs that have at least one descendant directly matching the search query */
  readonly filterMatchedParents: ReadonlySet<string>;
  /** All sessions retained after lineage-aware filtering */
  readonly keptSessions: readonly SessionItem[];
}

export interface SubagentExpandOptions {
  readonly activeSessionId?: string | null;
  readonly manualOverrides?: Readonly<Record<string, boolean>>;
  readonly filterMatchedParents?: ReadonlySet<string>;
}

export interface FlattenedSubagentRow {
  readonly session: SessionItem;
  readonly parentId: string;
  readonly depth: number;
  readonly hasChildren: boolean;
  readonly isExpanded: boolean;
  readonly summary: SubagentSummary | undefined;
}

export type StatusGroupKey = "attention" | "running" | "unread" | "recent";

export type SubtreeUrgentStatus = "approval" | "running" | "unread" | null;

export interface StatusGroupBucket {
  readonly key: StatusGroupKey;
  readonly label: string;
  readonly items: SessionItem[];
}

/**
 * Identify subagent sessions strictly via `origin === "subagent"`.
 * Forked sessions may carry `parentSessionId` without being subagents.
 */
export function isSubagentSession(session: SessionItem): boolean {
  return session.origin === "subagent";
}

export function isAttentionStatus(status: SessionItem["status"]): boolean {
  return status === "approval" || status === "question";
}

export function isBusySubagentStatus(status: SessionItem["status"]): boolean {
  return (
    status === "running" || status === "approval" || status === "question"
  );
}

/**
 * Identify a subagent/session in a failed or error state without conflating
 * active `running` or `attention` turns.
 */
export function isSubagentErrorStatus(
  session: SessionItem,
  opts?: BuildSubagentForestOptions,
): boolean {
  if (isAttentionStatus(session.status) || session.status === "running") {
    return false;
  }
  const rawStatus = session.status as string;
  if (rawStatus === "error" || rawStatus === "failed") {
    return true;
  }
  if (opts?.errorSessionIds?.has(session.id)) {
    return true;
  }
  if (opts?.sessionErrorsBySession?.[session.id]?.trim()) {
    return true;
  }
  if (
    session.status === "idle" &&
    session.subagentTiming?.lastTurnCompleted === false &&
    !session.subagentTiming.active
  ) {
    return true;
  }
  return false;
}

const SUBAGENT_CHILD_TIER_RANK: Readonly<
  Record<SubagentChildPriorityTier, number>
> = {
  attention: 0,
  running: 1,
  error: 2,
  settled: 3,
};

export function getSubagentChildPriorityTier(
  session: SessionItem,
  summary: SubagentSummary | undefined,
  errorSessionIds: ReadonlySet<string>,
): SubagentChildPriorityTier {
  if (isAttentionStatus(session.status) || (summary && summary.attentionCount > 0)) {
    return "attention";
  }
  if (session.status === "running" || (summary && summary.runningCount > 0)) {
    return "running";
  }
  if (errorSessionIds.has(session.id) || (summary && summary.errorCount > 0)) {
    return "error";
  }
  return "settled";
}

function getSubagentRecencyMs(
  session: SessionItem,
  summary: SubagentSummary | undefined,
  createdAtByChildId: ReadonlyMap<string, number>,
): number {
  let best = 0;
  if (
    typeof session.updatedAtMs === "number" &&
    Number.isFinite(session.updatedAtMs)
  ) {
    best = Math.max(best, session.updatedAtMs);
  }
  const activeThrough = session.subagentTiming?.active?.through;
  if (typeof activeThrough === "number" && Number.isFinite(activeThrough)) {
    best = Math.max(best, activeThrough);
  }
  const activeSince = session.subagentTiming?.active?.since;
  if (typeof activeSince === "number" && Number.isFinite(activeSince)) {
    best = Math.max(best, activeSince);
  }
  const catalogCreatedAt = createdAtByChildId.get(session.id);
  if (typeof catalogCreatedAt === "number" && Number.isFinite(catalogCreatedAt)) {
    best = Math.max(best, catalogCreatedAt);
  }
  if (summary && Number.isFinite(summary.latestUpdatedAtMs)) {
    best = Math.max(best, summary.latestUpdatedAtMs);
  }
  return best;
}

function wouldCreateCycle(
  candidateParentId: string,
  childId: string,
  parentByChild: ReadonlyMap<string, string>,
): boolean {
  let cur: string | undefined = candidateParentId;
  const seen = new Set<string>([childId]);
  while (cur) {
    if (seen.has(cur)) return true;
    seen.add(cur);
    cur = parentByChild.get(cur);
  }
  return false;
}

/**
 * Build a cycle-safe parent -> subagent forest from a flat list of sessions.
 * - Non-subagent sessions (including forks with `parentSessionId`) always stay at root level.
 * - Orphan subagents whose `parentSessionId` is missing from `sessions` degrade gracefully to root level.
 * - Cyclic parent references are broken cleanly without dropping any session.
 * - Direct children of every parent (at every nesting depth) are deterministically sorted by:
 *   Tier 1 `attention` > Tier 2 `running` > Tier 3 `error` > Tier 4 `settled`,
 *   then most recently updated/created descending, then `id` ascending for deterministic ties.
 */
export function buildSubagentForest(
  sessions: readonly SessionItem[],
  opts?: BuildSubagentForestOptions,
): SubagentForest {
  const sessionById = new Map<string, SessionItem>();
  const uniqueSessions: SessionItem[] = [];
  const errorSessionIds = new Set<string>();
  const createdAtByChildId = new Map<string, number>();

  for (const s of sessions) {
    if (sessionById.has(s.id)) continue;
    sessionById.set(s.id, s);
    uniqueSessions.push(s);
    if (isSubagentErrorStatus(s, opts)) {
      errorSessionIds.add(s.id);
    }
    if (s.subagentChildren) {
      for (const entry of s.subagentChildren) {
        if (
          typeof entry.createdAt === "number" &&
          Number.isFinite(entry.createdAt)
        ) {
          const prev = createdAtByChildId.get(entry.id) ?? 0;
          if (entry.createdAt > prev) {
            createdAtByChildId.set(entry.id, entry.createdAt);
          }
        }
      }
    }
  }

  const parentByChild = new Map<string, string>();
  const mutableChildren = new Map<string, SessionItem[]>();

  for (const s of uniqueSessions) {
    if (!isSubagentSession(s)) continue;
    const parentId = s.parentSessionId?.trim();
    if (!parentId || !sessionById.has(parentId)) continue;
    if (wouldCreateCycle(parentId, s.id, parentByChild)) continue;

    parentByChild.set(s.id, parentId);
    const list = mutableChildren.get(parentId);
    if (list) list.push(s);
    else mutableChildren.set(parentId, [s]);
  }

  const rootSessions: SessionItem[] = [];
  for (const s of uniqueSessions) {
    if (!parentByChild.has(s.id)) {
      rootSessions.push(s);
    }
  }

  const summaryByParent = new Map<string, SubagentSummary>();
  const computeSummary = (
    parentId: string,
    visiting: Set<string>,
  ): SubagentSummary => {
    const cached = summaryByParent.get(parentId);
    if (cached) return cached;

    const children = mutableChildren.get(parentId) ?? [];
    let runningCount = 0;
    let attentionCount = 0;
    let errorCount = 0;
    let unreadCount = 0;
    let latestUpdatedAtMs = 0;
    const descendantIds = new Set<string>();

    visiting.add(parentId);
    for (const child of children) {
      if (visiting.has(child.id)) continue;
      descendantIds.add(child.id);
      if (isAttentionStatus(child.status)) attentionCount += 1;
      else if (child.status === "running") runningCount += 1;
      else if (errorSessionIds.has(child.id)) errorCount += 1;
      if (!child.archived && child.unread === true) unreadCount += 1;
      if (
        !child.archived &&
        typeof child.updatedAtMs === "number" &&
        Number.isFinite(child.updatedAtMs)
      ) {
        latestUpdatedAtMs = Math.max(latestUpdatedAtMs, child.updatedAtMs);
      }

      if (mutableChildren.has(child.id)) {
        const sub = computeSummary(child.id, visiting);
        runningCount += sub.runningCount;
        attentionCount += sub.attentionCount;
        errorCount += sub.errorCount;
        unreadCount += sub.unreadCount;
        latestUpdatedAtMs = Math.max(latestUpdatedAtMs, sub.latestUpdatedAtMs);
        for (const id of sub.descendantIds) {
          descendantIds.add(id);
        }
      }
    }
    visiting.delete(parentId);

    const summary: SubagentSummary = {
      total: descendantIds.size,
      runningCount,
      attentionCount,
      errorCount,
      busyCount: runningCount + attentionCount,
      unreadCount,
      latestUpdatedAtMs,
      descendantIds,
      hasActiveDescendant: (activeSessionId) =>
        Boolean(activeSessionId && descendantIds.has(activeSessionId)),
    };
    summaryByParent.set(parentId, summary);
    return summary;
  };

  for (const parentId of mutableChildren.keys()) {
    computeSummary(parentId, new Set<string>());
  }

  for (const children of mutableChildren.values()) {
    if (children.length <= 1) continue;
    children.sort((a, b) => {
      const subA = summaryByParent.get(a.id);
      const subB = summaryByParent.get(b.id);
      const rankA =
        SUBAGENT_CHILD_TIER_RANK[
          getSubagentChildPriorityTier(a, subA, errorSessionIds)
        ];
      const rankB =
        SUBAGENT_CHILD_TIER_RANK[
          getSubagentChildPriorityTier(b, subB, errorSessionIds)
        ];
      if (rankA !== rankB) return rankA - rankB;
      const tsA = getSubagentRecencyMs(a, subA, createdAtByChildId);
      const tsB = getSubagentRecencyMs(b, subB, createdAtByChildId);
      if (tsA !== tsB) return tsB - tsA;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }

  return {
    rootSessions,
    childrenByParent: mutableChildren,
    parentByChild,
    sessionById,
    summaryByParent,
    errorSessionIds,
  };
}

export function matchesSessionQuery(
  session: SessionItem,
  normalizedQuery: string,
): boolean {
  if (!normalizedQuery) return true;
  return (
    session.title.toLowerCase().includes(normalizedQuery) ||
    session.project.toLowerCase().includes(normalizedQuery) ||
    session.hostName.toLowerCase().includes(normalizedQuery) ||
    session.branch.toLowerCase().includes(normalizedQuery) ||
    (session.subagentLabel?.toLowerCase().includes(normalizedQuery) ?? false) ||
    (session.subagentName?.toLowerCase().includes(normalizedQuery) ?? false)
  );
}

/**
 * Filter a subagent forest by search query while preserving lineage:
 * - If a subagent matches, keep all of its ancestors visible and record them in `filterMatchedParents`
 *   so the path to the matched subagent auto-expands.
 * - If a parent matches directly, keep its subtree attached under it so the user can inspect it.
 */
export function filterForestByQuery(
  forest: SubagentForest,
  query: string,
): FilteredSubagentForest {
  const q = query.trim().toLowerCase();
  const allSessions = Array.from(forest.sessionById.values());
  if (!q) {
    return {
      forest,
      filterMatchedParents: new Set<string>(),
      keptSessions: allSessions,
    };
  }

  const directMatches = new Set<string>();
  for (const s of allSessions) {
    if (matchesSessionQuery(s, q)) {
      directMatches.add(s.id);
    }
  }

  const filterMatchedParents = new Set<string>();
  for (const matchedId of directMatches) {
    let cur = forest.parentByChild.get(matchedId);
    const seen = new Set<string>([matchedId]);
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      filterMatchedParents.add(cur);
      cur = forest.parentByChild.get(cur);
    }
  }

  const hasMatchedAncestor = (sessionId: string): boolean => {
    let cur = forest.parentByChild.get(sessionId);
    const seen = new Set<string>([sessionId]);
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (directMatches.has(cur)) return true;
      cur = forest.parentByChild.get(cur);
    }
    return false;
  };

  const keptSessions = allSessions.filter(
    (s) =>
      directMatches.has(s.id) ||
      filterMatchedParents.has(s.id) ||
      hasMatchedAncestor(s.id),
  );

  return {
    forest: buildSubagentForest(keptSessions, {
      errorSessionIds: forest.errorSessionIds,
    }),
    filterMatchedParents,
    keptSessions,
  };
}

/**
 * Smart auto-expand rule for a parent session with subagents:
 * 1. Explicit manual override (`true` / `false`) always wins.
 * 2. Auto-expanded when any descendant matches the active search filter.
 * 3. Auto-expanded when any descendant is running, waiting approval/question, or active.
 * 4. Collapsed once all descendants are settled/idle and none is active.
 */
export function isSubagentParentExpanded(
  parentId: string,
  summary: SubagentSummary | undefined,
  opts: SubagentExpandOptions = {},
): boolean {
  if (!summary || summary.total === 0) return false;
  const override = opts.manualOverrides?.[parentId];
  if (override !== undefined) return override;
  if (opts.filterMatchedParents?.has(parentId)) return true;
  if (summary.runningCount > 0 || summary.attentionCount > 0) return true;
  if (summary.hasActiveDescendant(opts.activeSessionId)) return true;
  return false;
}

/**
 * Strategy A (Active Peek + Bounded Expand) child selector for a parent session:
 * - Explicit manual collapse (`manualOverrides[parentId] === false`): hide all children.
 * - Explicit manual expand (`manualOverrides[parentId] === true`) or search match
 *   (`filterMatchedParents.has(parentId)`): show all priority-sorted children (`isPeekMode: false`).
 * - Default (auto / Active Peek):
 *   - Surface only active (`attention` / `running`, including nested active subtrees) children,
 *     capped at `maxPeek` (default 3).
 *   - Also retain the branch containing `activeSessionId` so the user never loses visual context
 *     of their active selection even when it is settled.
 *   - Completed one-shot children stay tucked away (not auto-expanded).
 */
export function selectVisibleSubagentChildren(
  parentId: string,
  forest: SubagentForest,
  opts: SubagentExpandOptions & { readonly maxPeek?: number } = {},
): VisibleSubagentChildrenSelection {
  const allChildren = forest.childrenByParent.get(parentId) ?? [];
  if (allChildren.length === 0) {
    return { visibleChildren: [], hiddenCount: 0, isPeekMode: false };
  }

  const override = opts.manualOverrides?.[parentId];
  if (override === false) {
    return {
      visibleChildren: [],
      hiddenCount: allChildren.length,
      isPeekMode: false,
    };
  }
  if (override === true || opts.filterMatchedParents?.has(parentId)) {
    return {
      visibleChildren: allChildren,
      hiddenCount: 0,
      isPeekMode: false,
    };
  }

  const limit = Math.max(0, opts.maxPeek ?? DEFAULT_SUBAGENT_PEEK_LIMIT);
  const pickedIds = new Set<string>();
  let activePicked = 0;

  for (const child of allChildren) {
    if (activePicked >= limit) break;
    const sub = forest.summaryByParent.get(child.id);
    const isActiveBranch =
      isBusySubagentStatus(child.status) ||
      Boolean(sub && (sub.attentionCount > 0 || sub.runningCount > 0));
    if (isActiveBranch) {
      pickedIds.add(child.id);
      activePicked += 1;
    }
  }

  const activeSessionId = opts.activeSessionId;
  if (activeSessionId) {
    for (const child of allChildren) {
      if (pickedIds.has(child.id)) continue;
      if (
        child.id === activeSessionId ||
        forest.summaryByParent
          .get(child.id)
          ?.hasActiveDescendant(activeSessionId)
      ) {
        pickedIds.add(child.id);
      }
    }
  }

  if (pickedIds.size === 0) {
    return {
      visibleChildren: [],
      hiddenCount: allChildren.length,
      isPeekMode: false,
    };
  }

  const visibleChildren = allChildren.filter((c) => pickedIds.has(c.id));
  return {
    visibleChildren,
    hiddenCount: allChildren.length - visibleChildren.length,
    isPeekMode: true,
  };
}

/**
 * Return the visible flattened descendant rows beneath `parentId` in display order,
 * strictly synchronized with `selectVisibleSubagentChildren` at every nesting level.
 */
export function flattenVisibleSubagents(
  parentId: string,
  forest: SubagentForest,
  opts: SubagentExpandOptions & { readonly maxPeek?: number } = {},
): FlattenedSubagentRow[] {
  const result: FlattenedSubagentRow[] = [];
  const visited = new Set<string>([parentId]);

  const walk = (curParentId: string, depth: number) => {
    const selection = selectVisibleSubagentChildren(curParentId, forest, opts);
    if (selection.visibleChildren.length === 0) return;
    for (const child of selection.visibleChildren) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      const summary = forest.summaryByParent.get(child.id);
      const hasChildren = Boolean(summary && summary.total > 0);
      const childSelection = hasChildren
        ? selectVisibleSubagentChildren(child.id, forest, opts)
        : null;
      const isExpanded = Boolean(
        childSelection && childSelection.visibleChildren.length > 0,
      );
      result.push({
        session: child,
        parentId: curParentId,
        depth,
        hasChildren,
        isExpanded,
        summary,
      });
      if (isExpanded) {
        walk(child.id, depth + 1);
      }
    }
  };

  walk(parentId, 1);
  return result;
}

/**
 * Compute the highest urgency bucket across a session and all of its subagent descendants.
 * Priority: attention (`approval` / `question`) > `running` > `recent`.
 */
export function getEffectiveSessionUrgency(
  session: SessionItem,
  forest: SubagentForest,
): "attention" | "running" | "recent" {
  const summary = forest.summaryByParent.get(session.id);
  if (
    isAttentionStatus(session.status) ||
    (summary && summary.attentionCount > 0)
  ) {
    return "attention";
  }
  if (
    session.status === "running" ||
    (summary && summary.runningCount > 0)
  ) {
    return "running";
  }
  return "recent";
}

/**
 * Return true when an idle (non-attention, non-running) root session has an unseen completion
 * on itself (`root.unread === true`) or on any non-archived subagent descendant.
 */
export function hasUnseenCompletion(
  root: SessionItem,
  childrenOrForest?: SubagentForest | readonly SessionItem[],
): boolean {
  if (root.isDraft || root.archived) return false;
  if (childrenOrForest && "summaryByParent" in childrenOrForest) {
    if (getEffectiveSessionUrgency(root, childrenOrForest) !== "recent") {
      return false;
    }
    if (root.unread === true) return true;
    const summary = childrenOrForest.summaryByParent.get(root.id);
    return Boolean(summary && summary.unreadCount > 0);
  }
  if (isBusySubagentStatus(root.status)) return false;
  const descendants = childrenOrForest ?? [];
  if (descendants.some((c) => !c.archived && isBusySubagentStatus(c.status))) {
    return false;
  }
  if (root.unread === true) return true;
  return descendants.some((c) => !c.archived && c.unread === true);
}

/**
 * Resolve the effective activity timestamp across a root session and its subagent subtree.
 */
export function getEffectiveUpdatedAtMs(
  session: SessionItem,
  forest?: SubagentForest,
): number {
  const own =
    typeof session.updatedAtMs === "number" &&
    Number.isFinite(session.updatedAtMs)
      ? session.updatedAtMs
      : 0;
  const sub = forest?.summaryByParent.get(session.id)?.latestUpdatedAtMs ?? 0;
  return Math.max(own, sub);
}

/**
 * Classify a root session into its 4-tier inbox priority bucket:
 * `attention` (`approval`/`question`) > `running` > `unread` (completed unseen) > `recent`.
 */
export function getSessionPriorityTier(
  session: SessionItem,
  forest: SubagentForest,
): StatusGroupKey {
  const urgency = getEffectiveSessionUrgency(session, forest);
  if (urgency === "attention") return "attention";
  if (urgency === "running") return "running";
  if (hasUnseenCompletion(session, forest)) return "unread";
  return "recent";
}

const PRIORITY_TIER_RANK: Readonly<Record<StatusGroupKey, number>> = {
  attention: 0,
  running: 1,
  unread: 2,
  recent: 3,
};

function compareByUpdatedAtDesc(
  a: SessionItem,
  b: SessionItem,
  forest: SubagentForest,
): number {
  return getEffectiveUpdatedAtMs(b, forest) - getEffectiveUpdatedAtMs(a, forest);
}

/**
 * Sort root sessions within a workspace/worktree by priority tier
 * (`待处理` > `运行中` > `待查看` > `近期活跃`) and `updatedAtMs` descending within each tier.
 * Draft sessions always remain at the top.
 */
export function sortSessionsByPriority(
  sessions: readonly SessionItem[],
  forest: SubagentForest,
): SessionItem[] {
  return [...sessions].sort((a, b) => {
    const rankA = a.isDraft
      ? -1
      : PRIORITY_TIER_RANK[getSessionPriorityTier(a, forest)];
    const rankB = b.isDraft
      ? -1
      : PRIORITY_TIER_RANK[getSessionPriorityTier(b, forest)];
    if (rankA !== rankB) return rankA - rankB;
    return compareByUpdatedAtDesc(a, b, forest);
  });
}

/**
 * Compute urgent dot status across a set of root sessions plus their subagent subtrees.
 * Priority: `approval` > `running` > `unread` > `null`.
 */
export function computeSubtreeUrgentStatus(
  rootSessions: readonly SessionItem[],
  forest: SubagentForest,
): SubtreeUrgentStatus {
  let hasRunning = false;
  let hasUnread = false;
  for (const s of rootSessions) {
    const tier = getSessionPriorityTier(s, forest);
    if (tier === "attention") return "approval";
    if (tier === "running") hasRunning = true;
    else if (tier === "unread") hasUnread = true;
  }
  if (hasRunning) return "running";
  if (hasUnread) return "unread";
  return null;
}

/**
 * Count busy sessions across a list of root sessions and their subagent descendants.
 */
export function countSubtreeBusySessions(
  rootSessions: readonly SessionItem[],
  forest: SubagentForest,
): number {
  let count = 0;
  for (const s of rootSessions) {
    if (isBusySubagentStatus(s.status)) count += 1;
    const summary = forest.summaryByParent.get(s.id);
    if (summary) count += summary.busyCount;
  }
  return count;
}

/**
 * Build 4-tier status groups (`待处理 / 运行中 / 待查看 / 近期活跃`) from a subagent forest.
 * Attached subagents are never placed as top-level peers; instead, their parent is promoted
 * according to the highest priority across itself and its entire subagent subtree.
 */
export function buildStatusGroupsWithSubagents(
  forest: SubagentForest,
  draftSession: SessionItem | null,
): StatusGroupBucket[] {
  const attention: SessionItem[] = [];
  const running: SessionItem[] = [];
  const unread: SessionItem[] = [];
  const recentSessions: SessionItem[] = [];

  for (const s of forest.rootSessions) {
    const bucket = getSessionPriorityTier(s, forest);
    if (bucket === "attention") attention.push(s);
    else if (bucket === "running") running.push(s);
    else if (bucket === "unread") unread.push(s);
    else recentSessions.push(s);
  }

  attention.sort((a, b) => compareByUpdatedAtDesc(a, b, forest));
  running.sort((a, b) => compareByUpdatedAtDesc(a, b, forest));
  unread.sort((a, b) => compareByUpdatedAtDesc(a, b, forest));
  recentSessions.sort((a, b) => compareByUpdatedAtDesc(a, b, forest));

  const recent = draftSession
    ? [draftSession, ...recentSessions]
    : recentSessions;

  const groups: StatusGroupBucket[] = [
    { key: "attention", label: "待处理", items: attention },
    { key: "running", label: "运行中", items: running },
    { key: "unread", label: "待查看", items: unread },
    { key: "recent", label: "近期活跃", items: recent },
  ];
  return groups.filter((g) => g.items.length > 0);
}

export function formatSubagentSummaryTooltip(summary: SubagentSummary): string {
  const completedCount = Math.max(
    0,
    summary.total -
      summary.attentionCount -
      summary.runningCount -
      summary.errorCount,
  );
  const parts: string[] = [];
  if (summary.runningCount > 0) parts.push(`运行中 ${summary.runningCount}`);
  if (summary.attentionCount > 0) parts.push(`待处理 ${summary.attentionCount}`);
  if (summary.errorCount > 0) parts.push(`失败 ${summary.errorCount}`);
  if (completedCount > 0) parts.push(`已完成 ${completedCount}`);
  if (parts.length === 0) parts.push(`共 ${summary.total} 个`);
  parts.push("点击展开/收起子代理");
  return parts.join(" · ");
}

export function getSubagentDisplayTitle(session: SessionItem): string {
  return (
    session.subagentLabel?.trim() ||
    session.title?.trim() ||
    session.subagentName?.trim() ||
    "子任务"
  );
}

export function getSubagentModeHint(session: SessionItem): string | null {
  if (session.subagentMode === "one-shot") return "只读";
  if (session.subagentMode === "continuable") return "可续聊";
  return null;
}

export function formatCompactDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  if (ms < 1000) return "<1s";
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) {
    return remSec > 0 ? `${totalMin}m ${remSec}s` : `${totalMin}m`;
  }
  const hours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
}

export function formatSubagentDuration(
  session: SessionItem,
  nowMs?: number,
): string | null {
  if (session.status === "running") {
    if (session.elapsed?.trim()) return session.elapsed.trim();
    const timing = session.subagentTiming;
    if (timing) {
      const activeMs = timing.active
        ? Math.max(
            0,
            Math.max(timing.active.through, nowMs ?? timing.active.through) -
              timing.active.since,
          )
        : 0;
      const total = Math.max(0, timing.settledMs) + activeMs;
      const formatted = formatCompactDurationMs(total);
      if (formatted) return formatted;
    }
    return "运行中";
  }

  const timing = session.subagentTiming;
  if (timing && timing.settledMs > 0) {
    const formatted = formatCompactDurationMs(timing.settledMs);
    if (formatted) return formatted;
  }
  return session.updatedLabel?.trim() || null;
}
