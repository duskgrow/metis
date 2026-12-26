import {
  normalizeWorkspacePath,
  sameWorkspacePath,
  workspaceGitKey,
} from "./path-utils";
import { isHiddenInternalSessionItem } from "./session-tree";
import type {
  DesktopSnapshot,
  DraftGitConfig,
  MessageItem,
  SessionItem,
  WorkHostSnapshotState,
  WorkspaceGitWorktreeEntry,
  WorkspaceGitWorktreesResult,
} from "./types";

export interface ReconcileActiveSessionOptions {
  /** Session IDs that were just archived or removed. */
  readonly affectedSessionIds?: ReadonlySet<string>;
  /** Session list snapshot BEFORE mutation (used to find adjacent sibling & host/project). */
  readonly prevSessions?: readonly SessionItem[];
}

export interface ReconcileActiveSessionResult {
  readonly changed: boolean;
  readonly previousActiveId: string | null;
  readonly previousActiveSession: SessionItem | null;
  readonly nextActiveSession: SessionItem | null;
}

export function pickNextActiveSession(
  currentSessions: readonly SessionItem[],
  activeSessionId: string,
  opts?: ReconcileActiveSessionOptions,
): SessionItem | null {
  const affected = opts?.affectedSessionIds;
  const sourceList = opts?.prevSessions ?? currentSessions;

  const eligibleById = new Map<string, SessionItem>();
  for (const s of currentSessions) {
    if (s.archived || s.isDraft || s.origin === "subagent") continue;
    if (affected?.has(s.id)) continue;
    eligibleById.set(s.id, s);
  }
  if (eligibleById.size === 0) return null;

  const prevGlobalIdx = sourceList.findIndex((s) => s.id === activeSessionId);
  const anchor = prevGlobalIdx >= 0 ? sourceList[prevGlobalIdx]! : undefined;

  // 1. Prefer an active sibling in the same host & same project (next adjacent, then previous).
  if (anchor) {
    const siblings = sourceList.filter(
      (s) => s.hostId === anchor.hostId && s.project === anchor.project,
    );
    const anchorSibIdx = siblings.findIndex((s) => s.id === activeSessionId);
    if (anchorSibIdx >= 0) {
      for (let i = anchorSibIdx + 1; i < siblings.length; i += 1) {
        const hit = eligibleById.get(siblings[i]!.id);
        if (hit) return hit;
      }
      for (let i = anchorSibIdx - 1; i >= 0; i -= 1) {
        const hit = eligibleById.get(siblings[i]!.id);
        if (hit) return hit;
      }
    }
    for (const s of currentSessions) {
      if (
        s.hostId === anchor.hostId &&
        s.project === anchor.project &&
        eligibleById.has(s.id)
      ) {
        return eligibleById.get(s.id)!;
      }
    }
  }

  // 2. Otherwise pick the next adjacent active session globally (then previous, then first available).
  if (prevGlobalIdx >= 0) {
    for (let i = prevGlobalIdx + 1; i < sourceList.length; i += 1) {
      const hit = eligibleById.get(sourceList[i]!.id);
      if (hit) return hit;
    }
    for (let i = prevGlobalIdx - 1; i >= 0; i -= 1) {
      const hit = eligibleById.get(sourceList[i]!.id);
      if (hit) return hit;
    }
  }

  for (const s of currentSessions) {
    const hit = eligibleById.get(s.id);
    if (hit) return hit;
  }
  return null;
}

/**
 * Reconciles `state.activeSessionId` when one or more sessions are archived or removed,
 * or during hydration.
 * - If `state.activeSessionId` is empty (`""` or `null`):
 *   - Respects an explicit `state.activeWorkspace` (e.g. user clicked an empty workspace)
 *     or active `state.draftSession`, leaving `state.activeSessionId` untouched.
 *   - Only auto-selects a fallback top-level session when BOTH `activeSessionId` is empty
 *     AND `activeWorkspace` is null (and no `draftSession` and no `affectedSessionIds` mutation).
 * - If `state.activeSessionId` is NOT in `affectedSessionIds` AND still exists in `state.sessions`,
 *   does nothing (preserving explicitly opened archived sessions during hydration).
 * - Otherwise transitions `state.activeSessionId` to the best next active session or `null`.
 */
export function reconcileActiveSession(
  state: DesktopSnapshot,
  opts?: ReconcileActiveSessionOptions,
): ReconcileActiveSessionResult {
  const prevActiveId = state.activeSessionId;
  if (!prevActiveId) {
    if (state.draftSession || state.activeWorkspace || opts?.affectedSessionIds) {
      return {
        changed: false,
        previousActiveId: null,
        previousActiveSession: null,
        nextActiveSession: null,
      };
    }
    const fallback = pickNextActiveSession(state.sessions, "", opts);
    if (!fallback) {
      return {
        changed: false,
        previousActiveId: null,
        previousActiveSession: null,
        nextActiveSession: null,
      };
    }
    state.activeSessionId = fallback.id;
    state.activeWorkspace = {
      hostId: fallback.hostId,
      project: fallback.project,
      cwd: fallback.cwd,
    };
    return {
      changed: true,
      previousActiveId: null,
      previousActiveSession: null,
      nextActiveSession: fallback,
    };
  }
  const affected = opts?.affectedSessionIds;
  const stillExists = state.sessions.some((s) => s.id === prevActiveId);
  const isAffected = Boolean(affected?.has(prevActiveId));
  if (!isAffected && stillExists) {
    return {
      changed: false,
      previousActiveId: prevActiveId,
      previousActiveSession:
        state.sessions.find((s) => s.id === prevActiveId) ?? null,
      nextActiveSession: null,
    };
  }
  if (
    affected &&
    !isAffected &&
    !stillExists &&
    opts?.prevSessions &&
    !opts.prevSessions.some((s) => s.id === prevActiveId)
  ) {
    return {
      changed: false,
      previousActiveId: prevActiveId,
      previousActiveSession: null,
      nextActiveSession: null,
    };
  }
  const prevSessions = opts?.prevSessions ?? state.sessions;
  const previousActiveSession =
    prevSessions.find((s) => s.id === prevActiveId) ??
    state.sessions.find((s) => s.id === prevActiveId) ??
    null;
  const nextActiveSession = pickNextActiveSession(
    state.sessions,
    prevActiveId,
    opts,
  );
  state.activeSessionId = nextActiveSession ? nextActiveSession.id : null;
  if (nextActiveSession) {
    state.activeWorkspace = {
      hostId: nextActiveSession.hostId,
      project: nextActiveSession.project,
      cwd: nextActiveSession.cwd,
    };
  }
  return {
    changed: true,
    previousActiveId: prevActiveId,
    previousActiveSession,
    nextActiveSession,
  };
}

export function isDraftSessionId(sessionId?: string | null): boolean {
  return Boolean(sessionId && sessionId.startsWith("draft:"));
}

export function normalizeDraftGitConfig(
  config?: DraftGitConfig,
): DraftGitConfig {
  if (!config || config.mode === "local") {
    return { mode: "local" };
  }
  if (config.mode === "existing-worktree") {
    const worktreePath = config.worktreePath?.trim();
    const worktreeBranch = config.worktreeBranch?.trim();
    return {
      mode: "existing-worktree",
      ...(worktreePath ? { worktreePath } : {}),
      ...(worktreeBranch ? { worktreeBranch } : {}),
      ...(config.isManagedWorktree !== undefined
        ? { isManagedWorktree: config.isManagedWorktree }
        : {}),
    };
  }
  const baseBranch = config.baseBranch?.trim();
  const branchName = config.branchName?.trim();
  return {
    mode: "worktree",
    ...(baseBranch ? { baseBranch } : {}),
    ...(branchName ? { branchName } : {}),
  };
}

function parentDirectoryOf(rawPath: string): string | undefined {
  const norm = normalizeWorkspacePath(rawPath);
  if (!norm || norm === "/" || /^[a-z]:\/$/.test(norm)) return undefined;
  const idx = norm.lastIndexOf("/");
  if (idx <= 0) return undefined;
  return norm.slice(0, idx);
}

export function setWorktreesCacheEntry(
  state: DesktopSnapshot,
  hostId: string,
  result: WorkspaceGitWorktreesResult,
): boolean {
  const repoRoot = result.repoRoot.trim();
  if (!hostId || !repoRoot) return false;
  const cache = state.worktreesByRepo as Record<
    string,
    WorkspaceGitWorktreesResult
  >;
  cache[workspaceGitKey(hostId, repoRoot)] = {
    repoRoot,
    managedRoot: result.managedRoot,
    worktrees: result.worktrees.map((w) => ({ ...w })),
    refreshedAt: result.refreshedAt,
  };
  return true;
}

export function upsertWorktreeCacheEntry(
  state: DesktopSnapshot,
  hostId: string,
  params: {
    readonly repoRoot: string;
    readonly managedRoot?: string;
    readonly entry: WorkspaceGitWorktreeEntry;
    readonly now?: number;
  },
): boolean {
  const repoRoot = params.repoRoot.trim();
  const entryPath = params.entry.path.trim();
  if (!hostId || !repoRoot || !entryPath) return false;
  const key = workspaceGitKey(hostId, repoRoot);
  const cache = state.worktreesByRepo as Record<
    string,
    WorkspaceGitWorktreesResult
  >;
  const existing = cache[key];
  const refreshedAt = params.now ?? Date.now();
  const nextEntry: WorkspaceGitWorktreeEntry = {
    ...params.entry,
    path: entryPath,
  };

  if (existing) {
    const idx = existing.worktrees.findIndex((w) =>
      sameWorkspacePath(w.path, entryPath),
    );
    const nextWorktrees =
      idx >= 0
        ? existing.worktrees.map((w, i) => (i === idx ? nextEntry : { ...w }))
        : [...existing.worktrees.map((w) => ({ ...w })), nextEntry];
    cache[key] = {
      repoRoot: existing.repoRoot,
      managedRoot: params.managedRoot?.trim() || existing.managedRoot,
      worktrees: nextWorktrees,
      refreshedAt,
    };
    return true;
  }

  const mainGit = state.gitStatusByCwd[key];
  const cleanRoot = repoRoot.replace(/[/\\]+$/, "");
  const managedRoot =
    params.managedRoot?.trim() ||
    parentDirectoryOf(entryPath) ||
    `${cleanRoot}/.worktrees`;
  const mainEntry: WorkspaceGitWorktreeEntry = {
    path: repoRoot,
    branch: mainGit?.branch ?? "",
    ...(mainGit?.headSha ? { headSha: mainGit.headSha } : {}),
    detached: mainGit?.detached ?? false,
    isMain: true,
    isManaged: false,
    pathExists: mainGit?.pathExists ?? true,
    ...(mainGit?.dirtyCount !== undefined
      ? { dirtyCount: mainGit.dirtyCount }
      : {}),
    prunable: false,
  };
  const worktrees = sameWorkspacePath(repoRoot, entryPath)
    ? [nextEntry]
    : [mainEntry, nextEntry];
  cache[key] = {
    repoRoot,
    managedRoot,
    worktrees,
    refreshedAt,
  };
  return true;
}

export function pruneWorktreeFromCache(
  state: DesktopSnapshot,
  hostId: string,
  removedPaths: readonly string[],
): boolean {
  const targets = removedPaths
    .map((p) => normalizeWorkspacePath(p))
    .filter(Boolean);
  if (!hostId || targets.length === 0) return false;
  const cache = state.worktreesByRepo as Record<
    string,
    WorkspaceGitWorktreesResult
  >;
  const hostPrefix = `${hostId}::`;
  let changed = false;
  for (const [key, entry] of Object.entries(cache)) {
    if (!key.startsWith(hostPrefix)) continue;
    const nextWorktrees = entry.worktrees.filter(
      (w) => !targets.some((t) => sameWorkspacePath(w.path, t)),
    );
    if (nextWorktrees.length !== entry.worktrees.length) {
      cache[key] = {
        ...entry,
        worktrees: nextWorktrees,
      };
      changed = true;
    }
  }
  return changed;
}

export function purgeHostWorktreesFromCache(
  state: DesktopSnapshot,
  hostId: string,
): boolean {
  if (!hostId) return false;
  const cache = state.worktreesByRepo as Record<
    string,
    WorkspaceGitWorktreesResult
  >;
  const hostPrefix = `${hostId}::`;
  let changed = false;
  for (const key of Object.keys(cache)) {
    if (key.startsWith(hostPrefix)) {
      delete cache[key];
      changed = true;
    }
  }
  return changed;
}

function isOrdinaryDshSession(
  s: Pick<SessionItem, "id" | "isDraft" | "origin" | "provider">,
): boolean {
  return (
    !s.isDraft &&
    s.origin !== "subagent" &&
    !s.id.startsWith("draft:") &&
    !s.id.startsWith("acp-") &&
    !s.id.startsWith("acp:") &&
    !(s.provider && s.provider.startsWith("acp:"))
  );
}

export function findBorrowableSessionId(
  sessions: readonly SessionItem[],
  draft: Pick<SessionItem, "hostId" | "cwd" | "project"> | null | undefined,
): string | undefined {
  if (!draft) return undefined;
  const targetCwd = draft.cwd ? normalizeWorkspacePath(draft.cwd) : "";
  const candidates = sessions.filter(
    (s) =>
      !s.archived &&
      isOrdinaryDshSession(s) &&
      s.hostId === draft.hostId,
  );
  if (targetCwd) {
    const byCwd = candidates.find(
      (s) => s.cwd && normalizeWorkspacePath(s.cwd) === targetCwd,
    );
    if (byCwd) return byCwd.id;
  }
  if (draft.project) {
    const byProject = candidates.find((s) => s.project === draft.project);
    if (byProject) return byProject.id;
  }
  return undefined;
}

/**
 * Resolve an ordinary (non-subagent, non-draft, non-ACP) DSH host session ID
 * suitable for DSH session-scoped host operations such as interactive
 * `TerminalController` PTYs.
 *
 * DSH's `ApiSessionAgentController` intentionally rejects subagent-origin
 * sessions with `session "<id>" is owned by subagent routing`, so when viewing
 * a subagent, draft, ACP session, or bare workspace, this walks up to the
 * owning non-subagent DSH ancestor or borrows an ordinary DSH session in the
 * same workspace.
 */
export function resolveHostTerminalSessionId(
  sessions: readonly SessionItem[],
  activeSession: SessionItem | null | undefined,
  activeWorkspace?: {
    readonly hostId: string;
    readonly cwd?: string;
    readonly worktreePath?: string;
    readonly project?: string;
  } | null,
): string | undefined {
  if (!activeSession) {
    if (!activeWorkspace) return undefined;
    return findBorrowableSessionId(sessions, {
      hostId: activeWorkspace.hostId,
      cwd: activeWorkspace.worktreePath ?? activeWorkspace.cwd ?? "",
      project: activeWorkspace.project ?? "",
    });
  }

  if (activeSession.origin === "subagent") {
    const byId = new Map<string, SessionItem>(sessions.map((s) => [s.id, s]));
    const visited = new Set<string>([activeSession.id]);
    let curParentId = activeSession.parentSessionId?.trim();
    let rootAncestor: SessionItem | undefined;
    while (curParentId && !visited.has(curParentId)) {
      visited.add(curParentId);
      const parent = byId.get(curParentId);
      if (!parent) break;
      if (parent.origin !== "subagent") {
        rootAncestor = parent;
        break;
      }
      curParentId = parent.parentSessionId?.trim();
    }

    const targetCwd = activeSession.cwd
      ? normalizeWorkspacePath(activeSession.cwd)
      : "";
    const ancestorIsOrdinary = Boolean(
      rootAncestor &&
        rootAncestor.hostId === activeSession.hostId &&
        isOrdinaryDshSession(rootAncestor),
    );
    if (ancestorIsOrdinary && rootAncestor && !rootAncestor.archived) {
      const ancestorCwd = rootAncestor.cwd
        ? normalizeWorkspacePath(rootAncestor.cwd)
        : "";
      if (!targetCwd || !ancestorCwd || ancestorCwd === targetCwd) {
        return rootAncestor.id;
      }
    }

    const borrowed = findBorrowableSessionId(sessions, activeSession);
    if (borrowed) return borrowed;

    if (ancestorIsOrdinary && rootAncestor) {
      return rootAncestor.id;
    }
    return undefined;
  }

  if (activeSession.isDraft || !isOrdinaryDshSession(activeSession)) {
    const effectiveCwd =
      activeSession.isDraft &&
      activeSession.draftGit?.mode === "existing-worktree" &&
      activeSession.draftGit.worktreePath
        ? activeSession.draftGit.worktreePath
        : activeSession.cwd;
    return findBorrowableSessionId(sessions, {
      hostId: activeSession.hostId,
      cwd: effectiveCwd,
      project: activeSession.project,
    });
  }

  return activeSession.id;
}

export function findSessionHostInWorkByNode(
  workByNode: Readonly<Record<string, WorkHostSnapshotState>> | undefined,
  sessionId: string,
): string | undefined {
  if (!workByNode || !sessionId) return undefined;
  for (const [nodeId, hostWork] of Object.entries(workByNode)) {
    const bridge = hostWork?.bridge;
    if (!bridge) continue;
    if (
      bridge.sessionBindings &&
      Object.prototype.hasOwnProperty.call(bridge.sessionBindings, sessionId)
    ) {
      return nodeId;
    }
    if (bridge.coordinatorSessions) {
      for (const coordSid of Object.values(bridge.coordinatorSessions)) {
        if (coordSid === sessionId) return nodeId;
      }
    }
    for (const item of bridge.pendingInteractions ?? []) {
      if (
        item?.source?.sessionId === sessionId ||
        item?.source?.subagentId === sessionId
      ) {
        return nodeId;
      }
    }
    for (const node of bridge.standaloneWorks ?? []) {
      if (
        node?.boundSessions?.some((s) => s?.sessionId === sessionId) ||
        node?.activeSubagents?.some(
          (sub) =>
            sub?.sessionId === sessionId || sub?.parentSessionId === sessionId,
        )
      ) {
        return nodeId;
      }
    }
    for (const cluster of bridge.connectedClusters ?? []) {
      if (
        cluster?.boundSessions?.some((s) => s?.sessionId === sessionId) ||
        cluster?.activeSubagents?.some(
          (sub) =>
            sub?.sessionId === sessionId || sub?.parentSessionId === sessionId,
        )
      ) {
        return nodeId;
      }
      for (const node of cluster?.nodes ?? []) {
        if (
          node?.boundSessions?.some((s) => s?.sessionId === sessionId) ||
          node?.activeSubagents?.some(
            (sub) =>
              sub?.sessionId === sessionId ||
              sub?.parentSessionId === sessionId,
          )
        ) {
          return nodeId;
        }
      }
    }
    for (const feed of bridge.recentAutonomousFeed ?? []) {
      if (feed?.sessionId === sessionId) return nodeId;
    }
  }
  return undefined;
}

export function nextSeqFor(messages: readonly MessageItem[]): number {
  let maxSeq = 0;
  for (const msg of messages) {
    if (msg.seq > maxSeq) maxSeq = msg.seq;
  }
  return maxSeq + 1;
}

export function recomputeHostCounts(state: DesktopSnapshot): void {
  for (const host of state.hosts) {
    host.runningCount = 0;
    host.pendingCount = 0;
  }
  for (const s of state.sessions) {
    if (s.archived || isHiddenInternalSessionItem(s)) continue;
    const host = state.hosts.find((h) => h.id === s.hostId);
    if (!host || host.lifecycle === "hidden") continue;
    if (s.status === "running") host.runningCount += 1;
    if (s.status === "approval" || s.status === "question")
      host.pendingCount += 1;
  }
}

export function formatSessionMarkdown(
  state: DesktopSnapshot,
  sessionId: string,
): string {
  const session = state.sessions.find((s) => s.id === sessionId);
  if (!session) return "";
  const messages = [...(state.messagesBySession[sessionId] ?? [])].sort(
    (a, b) => a.seq - b.seq,
  );
  const lines: string[] = [
    `# ${session.title}`,
    "",
    `- Host: \`${session.hostName}\` (${session.cwd})`,
    `- Branch: \`${session.branch}\``,
    `- Status: \`${session.status}\``,
    "",
  ];
  for (const msg of messages) {
    lines.push(
      `## #${msg.seq} ${msg.role === "user" ? "User" : "Metis Agent"} (${msg.timestamp})`,
      "",
    );
    if (msg.receipt) {
      const detail = msg.receipt.detail ? ` — ${msg.receipt.detail}` : "";
      const heading =
        msg.receipt.kind === "command"
          ? (msg.receipt.title ?? msg.receipt.decision)
          : msg.receipt.decision;
      const hostSuffix = msg.receipt.hostLabel
        ? ` (${msg.receipt.hostLabel})`
        : "";
      lines.push(
        `> [${msg.receipt.kind}] ${heading}${detail}${hostSuffix}`,
        "",
      );
    }
    lines.push(msg.content, "");
    const calls = msg.toolCalls ?? msg.tools ?? [];
    for (const tc of calls) {
      lines.push(
        `- Tool \`${tc.name}\`: ${tc.summary} (${tc.status}, ${tc.durationMs}ms)`,
      );
    }
    if (calls.length > 0) lines.push("");
    if (msg.deliverables && msg.deliverables.length > 0) {
      lines.push("### Deliverables", "");
      for (const d of msg.deliverables) {
        lines.push(`- \`${d.path}\` (${d.status}, +${d.added} -${d.removed})`);
      }
      lines.push("");
    }
  }
  return lines.join("\n").trim() + "\n";
}

export async function writeClipboardText(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function emitInfoToast(message: string): void {
  const trimmed = message.trim();
  if (!trimmed) return;
  if (typeof window !== "undefined" && typeof CustomEvent === "function") {
    try {
      window.dispatchEvent(
        new CustomEvent("metis:info-toast", { detail: { message: trimmed } }),
      );
    } catch {
      // Ignore in non-DOM environments.
    }
  }
}
