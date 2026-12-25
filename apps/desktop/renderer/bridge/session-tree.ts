import {
  isInternalMetisControlCwd,
  isInternalMetisSidecarCwd,
} from "./path-utils";
import type { SessionItem, WorkHostSnapshotState } from "./types";

export function isHiddenInternalSessionItem(
  session:
    | Pick<SessionItem, "origin" | "cwd" | "parentSessionId">
    | null
    | undefined,
): boolean {
  if (!session) return false;
  if (session.origin === "sidecar") return true;
  if (session.origin === "subagent" || Boolean(session.parentSessionId?.trim())) {
    return false;
  }
  return isInternalMetisControlCwd(session.cwd);
}

export function buildWorkBindingsByHostMap(
  workByNode?: Readonly<Record<string, WorkHostSnapshotState>>,
): Map<string, Readonly<Record<string, string>>> {
  const map = new Map<string, Readonly<Record<string, string>>>();
  if (!workByNode) return map;
  for (const [hostId, hostState] of Object.entries(workByNode)) {
    const bindings = hostState?.bridge?.sessionBindings;
    if (bindings) {
      map.set(hostId, bindings);
    }
  }
  return map;
}

/**
 * Session visibility predicate for Workspace Sidebar & ArchiveView:
 * - Sidecar Ask sessions (`origin === 'sidecar'` or `work/sidecar`) are strictly hidden.
 * - Unbound internal control-directory sessions (`work/scratch`, `acp-cwd`, `acp-overlay`)
 *   are hidden, while formal zero-workspace Work Runs bound to a Work remain visible.
 * - All user conversations, Work-bound sessions, and local subagents remain visible.
 */
export function isSidebarSessionVisible(
  session: SessionItem,
  allSessionsById: ReadonlyMap<string, SessionItem>,
  bindingsByHost?: ReadonlyMap<string, Readonly<Record<string, string>>>,
): boolean {
  if (session.origin === "sidecar" || isInternalMetisSidecarCwd(session.cwd)) {
    return false;
  }

  let root = session;
  const visited = new Set<string>([session.id]);
  let hops = 0;
  while (hops < 32 && root.parentSessionId?.trim()) {
    const parentId = root.parentSessionId.trim();
    if (visited.has(parentId)) break;
    visited.add(parentId);
    const parent = allSessionsById.get(parentId);
    if (!parent || parent.hostId !== root.hostId) {
      break;
    }
    if (parent.origin === "sidecar" || isInternalMetisSidecarCwd(parent.cwd)) {
      return false;
    }
    root = parent;
    hops += 1;
  }

  if (isHiddenInternalSessionItem(root)) {
    const hostBindings = bindingsByHost?.get(root.hostId);
    if (
      hostBindings &&
      (Boolean(hostBindings[root.id]) || Boolean(hostBindings[session.id]))
    ) {
      return true;
    }
    return false;
  }

  return true;
}

export function isSubagentSessionItem(
  session: Pick<SessionItem, "origin"> | null | undefined,
): boolean {
  return session?.origin === "subagent";
}

export function isBusySessionStatus(
  status: SessionItem["status"] | undefined,
): boolean {
  return (
    status === "running" || status === "approval" || status === "question"
  );
}

/**
 * Collect all descendant subagent session IDs rooted at `rootId` (arbitrary
 * depth), combining both forward `subagentChildren` catalog links and reverse
 * `parentSessionId` links with a cycle guard.
 */
export function collectSubagentDescendantIds(
  sessions: readonly SessionItem[],
  rootId: string,
): string[] {
  const byId = new Map<string, SessionItem>();
  const childrenByParent = new Map<string, string[]>();
  for (const s of sessions) {
    byId.set(s.id, s);
    if (s.origin === "subagent" && s.parentSessionId?.trim()) {
      const pid = s.parentSessionId.trim();
      const list = childrenByParent.get(pid);
      if (list) list.push(s.id);
      else childrenByParent.set(pid, [s.id]);
    }
  }

  const visited = new Set<string>([rootId]);
  const queue: string[] = [rootId];
  const descendants: string[] = [];

  while (queue.length > 0) {
    const curId = queue.shift()!;
    const cur = byId.get(curId);
    const candidateIds: string[] = [];
    if (cur?.subagentChildren) {
      for (const child of cur.subagentChildren) {
        if (child.id) candidateIds.push(child.id);
      }
    }
    const reverseChildren = childrenByParent.get(curId);
    if (reverseChildren) {
      for (const childId of reverseChildren) {
        candidateIds.push(childId);
      }
    }
    for (const childId of candidateIds) {
      if (visited.has(childId)) continue;
      const childSession = byId.get(childId);
      // Only traverse genuine subagent children (never forked root sessions).
      if (childSession && childSession.origin !== "subagent") continue;
      visited.add(childId);
      descendants.push(childId);
      queue.push(childId);
    }
  }

  return descendants;
}

/** Return `[rootId, ...descendantSubagentIds]` with deduplication. */
export function collectSessionTreeIds(
  sessions: readonly SessionItem[],
  rootId: string,
): string[] {
  return [rootId, ...collectSubagentDescendantIds(sessions, rootId)];
}

/** True when `rootId` or any descendant subagent is currently running or awaiting input. */
export function isSubtreeBusy(
  sessions: readonly SessionItem[],
  rootId: string,
): boolean {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  for (const id of collectSessionTreeIds(sessions, rootId)) {
    const s = byId.get(id);
    if (s && !s.archived && isBusySessionStatus(s.status)) {
      return true;
    }
  }
  return false;
}

/**
 * True when `sessionId` is a subagent whose parent (or any higher ancestor)
 * exists in `sessions` and is archived.
 */
export function hasArchivedAncestor(
  sessions: readonly SessionItem[],
  sessionId: string,
): boolean {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const start = byId.get(sessionId);
  if (!start || start.origin !== "subagent") return false;
  const visited = new Set<string>([start.id]);
  let curParentId = start.parentSessionId?.trim();
  while (curParentId && !visited.has(curParentId)) {
    visited.add(curParentId);
    const parent = byId.get(curParentId);
    if (!parent) return false;
    if (parent.archived) return true;
    if (parent.origin !== "subagent") return false;
    curParentId = parent.parentSessionId?.trim();
  }
  return false;
}

/**
 * If `sessionId` is a subagent under one or more archived ancestors in
 * `sessions`, return the highest archived ancestor so restore operations always
 * bring back the complete parent+subagent tree together.
 */
export function findHighestArchivedAncestor(
  sessions: readonly SessionItem[],
  sessionId: string,
): SessionItem | undefined {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  const start = byId.get(sessionId);
  if (!start || start.origin !== "subagent") return undefined;
  const visited = new Set<string>([start.id]);
  let highest: SessionItem | undefined;
  let curParentId = start.parentSessionId?.trim();
  while (curParentId && !visited.has(curParentId)) {
    visited.add(curParentId);
    const parent = byId.get(curParentId);
    if (!parent) break;
    if (parent.archived) highest = parent;
    if (parent.origin !== "subagent") break;
    curParentId = parent.parentSessionId?.trim();
  }
  return highest;
}

/**
 * True when `session` is a subagent whose `parentSessionId` resolves to an
 * existing session in `sessions` (as opposed to a true orphan whose parent is
 * completely missing).
 */
export function isAttachedSubagent(
  sessions: readonly SessionItem[],
  session: SessionItem,
): boolean {
  if (session.origin !== "subagent") return false;
  const parentId = session.parentSessionId?.trim();
  if (!parentId || parentId === session.id) return false;
  return sessions.some((s) => s.id === parentId);
}

/**
 * Self-healing pass for hydration/normalization: if any ancestor of a subagent
 * session is archived, mark the subagent archived as well so historical or
 * partially-archived subagents never leak into the active session list.
 */
export function propagateArchivedToDescendants(
  sessions: readonly SessionItem[],
): boolean {
  const byId = new Map(sessions.map((s) => [s.id, s]));
  let changed = false;

  for (const session of sessions) {
    if (session.origin !== "subagent") continue;
    const visited = new Set<string>([session.id]);
    let curParentId = session.parentSessionId?.trim();
    let archivedAncestor: SessionItem | undefined;
    while (curParentId && !visited.has(curParentId)) {
      visited.add(curParentId);
      const parent = byId.get(curParentId);
      if (!parent) break;
      if (parent.archived) {
        archivedAncestor = parent;
      }
      if (parent.origin !== "subagent") break;
      curParentId = parent.parentSessionId?.trim();
    }
    if (archivedAncestor && (!session.archived || session.status !== "archived")) {
      const mutable = session as {
        archived: boolean;
        status: SessionItem["status"];
        archivedAtMs?: number;
      };
      mutable.archived = true;
      mutable.status = "archived";
      if (
        mutable.archivedAtMs === undefined &&
        archivedAncestor.archivedAtMs !== undefined
      ) {
        mutable.archivedAtMs = archivedAncestor.archivedAtMs;
      }
      changed = true;
    }
  }

  return changed;
}

export interface TopLevelArchivedResult {
  readonly entries: SessionItem[];
  readonly subagentCountByRootId: Map<string, number>;
}

/**
 * Filter archived sessions to top-level entries for `ArchiveView` and the
 * sidebar `已归档 (N)` badge: attached archived subagents are folded into their
 * archived root session count instead of appearing as duplicate standalone rows,
 * while true orphan archived subagents remain visible and recoverable.
 */
export function filterTopLevelArchivedSessions(
  sessions: readonly SessionItem[],
  hostFilter?: string,
): TopLevelArchivedResult {
  const scoped = sessions.filter(
    (s) =>
      !isHiddenInternalSessionItem(s) &&
      (!hostFilter || hostFilter === "all" || s.hostId === hostFilter),
  );
  const archivedScoped = scoped.filter((s) => s.archived);
  const entries: SessionItem[] = [];
  const subagentCountByRootId = new Map<string, number>();

  for (const s of archivedScoped) {
    if (hasArchivedAncestor(scoped, s.id)) {
      continue;
    }
    entries.push(s);
  }

  for (const root of entries) {
    const descIds = collectSubagentDescendantIds(archivedScoped, root.id);
    if (descIds.length > 0) {
      subagentCountByRootId.set(root.id, descIds.length);
    }
  }

  return { entries, subagentCountByRootId };
}

export interface RootWorkspaceSessionStats {
  readonly activeIdleSessions: SessionItem[];
  readonly busySessions: SessionItem[];
  readonly archivedCount: number;
}

/**
 * Compute workspace/worktree session stats at the root-session tree level so
 * attached subagents do not inflate session counts while busy descendants keep
 * their root session classified as busy.
 */
export function computeRootWorkspaceSessionStats(
  allSessions: readonly SessionItem[],
  matchesTarget: (session: SessionItem) => boolean,
): RootWorkspaceSessionStats {
  const matched = allSessions.filter(
    (s) => !s.isDraft && !isHiddenInternalSessionItem(s) && matchesTarget(s),
  );
  const matchedIds = new Set(matched.map((s) => s.id));
  const activeIdleSessions: SessionItem[] = [];
  const busySessions: SessionItem[] = [];
  let archivedCount = 0;

  for (const s of matched) {
    const attachedToMatchedParent =
      s.origin === "subagent" &&
      Boolean(s.parentSessionId) &&
      matchedIds.has(s.parentSessionId!);
    if (attachedToMatchedParent) continue;

    if (s.archived) {
      archivedCount += 1;
      continue;
    }
    if (isSubtreeBusy(allSessions, s.id)) {
      busySessions.push(s);
    } else {
      activeIdleSessions.push(s);
    }
  }

  return { activeIdleSessions, busySessions, archivedCount };
}
