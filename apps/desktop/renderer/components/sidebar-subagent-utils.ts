import type { SessionItem } from "../bridge/types";

export interface SubagentSummary {
  readonly total: number;
  readonly runningCount: number;
  readonly attentionCount: number;
  readonly busyCount: number;
  readonly descendantIds: ReadonlySet<string>;
  readonly hasActiveDescendant: (
    activeSessionId: string | null | undefined,
  ) => boolean;
}

export interface SubagentForest {
  /** Top-level sessions: non-subagents plus orphan/cycle-broken subagents */
  readonly rootSessions: readonly SessionItem[];
  /** Direct attached subagent children indexed by parent session ID */
  readonly childrenByParent: ReadonlyMap<string, readonly SessionItem[]>;
  /** Resolved parent session ID for each attached subagent */
  readonly parentByChild: ReadonlyMap<string, string>;
  /** All sessions in this forest indexed by ID */
  readonly sessionById: ReadonlyMap<string, SessionItem>;
  /** Aggregated descendant summary for every session that has >= 1 attached child */
  readonly summaryByParent: ReadonlyMap<string, SubagentSummary>;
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

export interface StatusGroupBucket {
  readonly key: "attention" | "running" | "recent";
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
 */
export function buildSubagentForest(
  sessions: readonly SessionItem[],
): SubagentForest {
  const sessionById = new Map<string, SessionItem>();
  const uniqueSessions: SessionItem[] = [];
  for (const s of sessions) {
    if (sessionById.has(s.id)) continue;
    sessionById.set(s.id, s);
    uniqueSessions.push(s);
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
    const descendantIds = new Set<string>();

    visiting.add(parentId);
    for (const child of children) {
      if (visiting.has(child.id)) continue;
      descendantIds.add(child.id);
      if (isAttentionStatus(child.status)) attentionCount += 1;
      else if (child.status === "running") runningCount += 1;

      if (mutableChildren.has(child.id)) {
        const sub = computeSummary(child.id, visiting);
        runningCount += sub.runningCount;
        attentionCount += sub.attentionCount;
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
      busyCount: runningCount + attentionCount,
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

  return {
    rootSessions,
    childrenByParent: mutableChildren,
    parentByChild,
    sessionById,
    summaryByParent,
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
    forest: buildSubagentForest(keptSessions),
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
 * Return the visible flattened descendant rows beneath `parentId` in display order,
 * respecting expand/collapse state at every nesting level.
 */
export function flattenVisibleSubagents(
  parentId: string,
  forest: SubagentForest,
  opts: SubagentExpandOptions = {},
): FlattenedSubagentRow[] {
  const rootSummary = forest.summaryByParent.get(parentId);
  if (!isSubagentParentExpanded(parentId, rootSummary, opts)) {
    return [];
  }

  const result: FlattenedSubagentRow[] = [];
  const visited = new Set<string>([parentId]);

  const walk = (curParentId: string, depth: number) => {
    const children = forest.childrenByParent.get(curParentId);
    if (!children || children.length === 0) return;
    for (const child of children) {
      if (visited.has(child.id)) continue;
      visited.add(child.id);
      const summary = forest.summaryByParent.get(child.id);
      const hasChildren = Boolean(summary && summary.total > 0);
      const isExpanded =
        hasChildren && isSubagentParentExpanded(child.id, summary, opts);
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
 * Compute urgent dot status across a set of root sessions plus their subagent subtrees.
 */
export function computeSubtreeUrgentStatus(
  rootSessions: readonly SessionItem[],
  forest: SubagentForest,
): "approval" | "running" | null {
  let hasRunning = false;
  for (const s of rootSessions) {
    const urgency = getEffectiveSessionUrgency(s, forest);
    if (urgency === "attention") return "approval";
    if (urgency === "running") hasRunning = true;
  }
  return hasRunning ? "running" : null;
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
 * Build status groups (`待处理 / 运行中 / 近期活跃`) from a subagent forest.
 * Attached subagents are never placed as top-level peers; instead, their parent is promoted
 * according to the highest urgency across itself and its entire subagent subtree.
 */
export function buildStatusGroupsWithSubagents(
  forest: SubagentForest,
  draftSession: SessionItem | null,
): StatusGroupBucket[] {
  const attention: SessionItem[] = [];
  const running: SessionItem[] = [];
  const recentSessions: SessionItem[] = [];

  for (const s of forest.rootSessions) {
    const bucket = getEffectiveSessionUrgency(s, forest);
    if (bucket === "attention") attention.push(s);
    else if (bucket === "running") running.push(s);
    else recentSessions.push(s);
  }

  recentSessions.sort((a, b) => Number(b.pinned) - Number(a.pinned));
  const recent = draftSession
    ? [draftSession, ...recentSessions]
    : recentSessions;

  const groups: StatusGroupBucket[] = [
    { key: "attention", label: "待处理", items: attention },
    { key: "running", label: "运行中", items: running },
    { key: "recent", label: "近期活跃", items: recent },
  ];
  return groups.filter((g) => g.items.length > 0);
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
