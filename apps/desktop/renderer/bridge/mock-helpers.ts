import { bumpDiffRevision } from "./dsh-normalizers";
import {
  applyWorkspaceGitStatus,
  isSessionBusyStatus,
  validateWorktreeBranchName,
} from "./electron-actions";
import {
  buildBaseWorktreesByRepo,
  type MockRepoWorktreesState,
} from "./mock-fixtures";
import { createMockProviderActions } from "./mock-provider-actions";
import { buildNodeSettingsSchemas } from "./mock-settings";
import {
  createMockWorkspaceFileStore,
  getMockWorkspaceDiff,
  getMockWorkspaceFiles,
  listMockHostFiles,
  readMockHostFile,
  searchMockWorkspaceFiles,
} from "./mock-workspace";
import {
  isLikelyManagedWorktreePath,
  isSvgFilePath,
  normalizeWorkspacePath,
  pathBaseName,
  resolveMainRepoRootFromGit,
  sameWorkspacePath,
  workspaceGitKey,
} from "./path-utils";
import {
  findRoleSpecById,
  isMatchingRolePresetSelection,
  resolveDefaultModelSelection,
  resolveDefaultRoleId,
  syncDraftSessionWithRolePreset,
} from "./role-preset-utils";
import {
  formatSessionMarkdown,
  isDraftSessionId,
  nextSeqFor,
  pruneWorktreeFromCache,
  purgeHostWorktreesFromCache,
  reconcileActiveSession,
  recomputeHostCounts,
  setWorktreesCacheEntry,
  writeClipboardText,
} from "./snapshot-utils";
import type {
  ApprovalDecision,
  AuditReceipt,
  BranchDriftInfo,
  CreateWorkspaceWorktreeResult,
  DesktopSnapshot,
  DraftGitConfig,
  HostNode,
  RendererBridge,
  SessionItem,
  WorkspaceEntry,
  WorkspaceGitStatus,
  WorkspaceGitWorktreeEntry,
  WorkspaceGitWorktreesResult,
} from "./types";

export {
  formatSessionMarkdown,
  nextSeqFor,
  recomputeHostCounts,
  writeClipboardText,
};

export function slugifyMockWorktreeBranch(
  rawBranch: string,
  fallback: string,
): string {
  const cleaned = rawBranch
    .trim()
    .replace(/^metis\//, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || fallback;
}

async function runMockBoundedConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIndex = 0;
  const count = Math.max(1, Math.min(concurrency, items.length));
  const workers = Array.from({ length: count }, async () => {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      await worker(items[idx]!);
    }
  });
  await Promise.all(workers);
}

export const APPROVAL_LABEL: Record<ApprovalDecision, string> = {
  allow_once: "批准本次执行 (allow_once)",
  allow_session: "本会话内允许 (allow_session)",
  deny: "已拒绝执行 (deny)",
};

export function buildNewSession(
  id: string,
  host: HostNode,
  workspaceId: string,
): SessionItem {
  const entry = host.workspaceEntries?.find(
    (e) =>
      e.id === workspaceId ||
      e.project === workspaceId ||
      e.cwd === workspaceId,
  );
  const project = entry?.project ?? workspaceId;
  const cwd =
    entry?.cwd ?? (host.isLocal ? `~/project/${project}` : `/srv/${project}`);
  const branch = entry?.branch ?? "main";
  return {
    id,
    title: `${project} 新会话`,
    hostId: host.id,
    hostName: host.name,
    isRemote: !host.isLocal,
    project,
    ...(entry ? { workspaceId: entry.id } : {}),
    cwd,
    branch,
    ...(entry?.isWorktree !== undefined
      ? { isWorktree: entry.isWorktree }
      : {}),
    status: "idle",
    unread: false,
    pinned: false,
    archived: false,
    updatedLabel: "刚刚",
    updatedAtMs: Date.now(),
    cwdExists: true,
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    permissionPreset: "default",
    effort: "high",
    telemetry: {
      hostName: host.name,
      branch,
      mcpConnected: 2,
      backgroundJobs: 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 4,
      contextTokens: "5.1k / 200k",
    },
  };
}

export function appendReceiptMessage(
  state: DesktopSnapshot,
  sessionId: string,
  id: string,
  content: string,
  receipt: AuditReceipt,
): void {
  const list = state.messagesBySession[sessionId] ?? [];
  list.push({
    id,
    seq: nextSeqFor(list),
    role: "assistant",
    timestamp: "刚刚",
    content,
    receipt,
  });
  state.messagesBySession[sessionId] = list;
}

export type MockExtraActions = Pick<
  RendererBridge,
  | "createWorkspace"
  | "deleteWorkspace"
  | "checkWorkspacePaths"
  | "refreshWorkspaceGit"
  | "checkoutWorkspaceBranch"
  | "listWorkspaceWorktrees"
  | "removeWorkspaceWorktree"
  | "acknowledgeBranchDrift"
  | "selectModel"
  | "setDefaultModel"
  | "saveProviderConfig"
  | "saveCustomProvider"
  | "deleteCustomProvider"
  | "discoverProviderModels"
  | "browseRemoteDirectory"
  | "pickDirectory"
  | "pickFile"
  | "getMcpCatalog"
  | "setEngineMcpDefaults"
  | "refreshQuota"
  | "updateSettingsNamespace"
  | "updateHubConfig"
  | "setZoomFactor"
  | "setThemePreference"
  | "setDefaultDensity"
  | "hideHost"
  | "unhideHost"
  | "removeHost"
  | "dismissError"
  | "dismissSessionError"
  | "getWorkspaceDiff"
  | "getWorkspaceFiles"
  | "searchWorkspaceFiles"
  | "readWorkspaceFile"
  | "readWorkspaceFileDetail"
  | "writeWorkspaceFile"
  | "readHostFile"
  | "listHostFiles"
  | "reconnectHost"
  | "resyncHost"
  | "refreshWorkbench"
  | "copyPublicKey"
> &
  Required<
    Pick<RendererBridge, "createWorkspaceWorktree" | "discoverHostWorktrees">
  >;

export function createMockExtraActions(
  state: DesktopSnapshot,
  emit: () => void,
  worktreesByRepo: Record<
    string,
    MockRepoWorktreesState
  > = buildBaseWorktreesByRepo(),
): MockExtraActions {
  let mockWtSeq = 1;
  const mockFiles = createMockWorkspaceFileStore();
  const inFlightDiscoverWorktrees = new Map<
    string,
    Promise<WorkspaceGitWorktreesResult | null>
  >();
  const inFlightPathChecks = new Map<string, Promise<void>>();
  const findWorktreeBucket = (
    hostId: string,
    cwd: string,
  ): MockRepoWorktreesState | undefined => {
    const cachedRepoRoot =
      state.gitStatusByCwd[workspaceGitKey(hostId, cwd)]?.repoRoot;
    if (cachedRepoRoot) {
      const direct = worktreesByRepo[workspaceGitKey(hostId, cachedRepoRoot)];
      if (direct) return direct;
    }
    const direct = worktreesByRepo[workspaceGitKey(hostId, cwd)];
    if (direct) return direct;
    const norm = normalizeWorkspacePath(cachedRepoRoot || cwd);
    const prefix = `${hostId}::`;
    for (const [k, bucket] of Object.entries(worktreesByRepo)) {
      if (!k.startsWith(prefix)) continue;
      if (
        normalizeWorkspacePath(bucket.repoRoot) === norm ||
        bucket.worktrees.some((w) => normalizeWorkspacePath(w.path) === norm)
      ) {
        return bucket;
      }
    }
    return undefined;
  };

  const extraActions: MockExtraActions = {
    ...createMockProviderActions(state, emit),
    async createWorkspace(nodeId, path) {
      const host = state.hosts.find((h) => h.id === nodeId) ?? state.hosts[0];
      if (!host) return { ok: false };
      let targetPath = path?.trim();
      let consolidatedFromWorktree = false;

      if (host.status === "online" && targetPath) {
        const cachedGit =
          state.gitStatusByCwd[workspaceGitKey(host.id, targetPath)];
        let mainRoot: string | undefined;
        if (cachedGit?.isGitRepo && cachedGit.isWorktree) {
          mainRoot =
            cachedGit.mainRepoRoot?.trim() ||
            resolveMainRepoRootFromGit(cachedGit);
        }
        if (!mainRoot) {
          const bucket = findWorktreeBucket(host.id, targetPath);
          const matchedLinked = bucket?.worktrees.find(
            (w) => !w.isMain && sameWorkspacePath(w.path, targetPath),
          );
          if (bucket && matchedLinked) {
            mainRoot = bucket.repoRoot;
          }
        }
        if (mainRoot && !sameWorkspacePath(mainRoot, targetPath)) {
          targetPath = mainRoot;
          consolidatedFromWorktree = true;
        }
      }

      if (consolidatedFromWorktree && targetPath) {
        const existingMainEntry =
          host.workspaceEntries?.find(
            (e) =>
              Boolean(e.cwd) &&
              sameWorkspacePath(e.cwd, targetPath) &&
              e.isWorktree !== true &&
              e.isManagedWorktree !== true,
          ) ??
          host.workspaceEntries?.find(
            (e) => Boolean(e.cwd) && sameWorkspacePath(e.cwd, targetPath),
          );
        if (existingMainEntry) {
          void extraActions.listWorkspaceWorktrees(
            host.id,
            existingMainEntry.cwd,
            { includeStatus: false },
          );
          return {
            ok: true,
            project: existingMainEntry.project,
            workspaceId: existingMainEntry.id,
            cwd: existingMainEntry.cwd,
            created: false,
          };
        }
      }

      const name =
        targetPath?.split(/[/\\]/).filter(Boolean).pop() ||
        `workspace-${host.projects.length + 1}`;
      const existed = host.projects.includes(name);
      if (!existed) host.projects.push(name);
      const cwd =
        targetPath || (host.isLocal ? `~/project/${name}` : `/srv/${name}`);
      const wsId = `ws-${host.id}-${name}`;
      const entries = [...(host.workspaceEntries ?? [])];
      if (!entries.some((e) => e.id === wsId || sameWorkspacePath(e.cwd, cwd))) {
        entries.push({
          id: wsId,
          project: name,
          cwd,
          ...(host.status === "online" ? { pathExists: true } : {}),
          isGitRepo: true,
          isWorktree: false,
          branch: "main",
        });
        (
          host as { workspaceEntries?: readonly WorkspaceEntry[] }
        ).workspaceEntries = entries;
      }
      const key = workspaceGitKey(host.id, cwd);
      if (!state.gitStatusByCwd[key]) {
        state.gitStatusByCwd[key] = {
          cwd,
          pathExists: true,
          isGitRepo: true,
          repoRoot: cwd,
          isWorktree: false,
          branch: "main",
          detached: false,
          headSha: "0000001",
          mergeState: null,
          dirtyCount: 0,
          branches: [{ name: "main", current: true, headSha: "0000001" }],
          refreshedAt: Date.now(),
        };
      }
      emit();
      if (consolidatedFromWorktree) {
        void extraActions.listWorkspaceWorktrees(host.id, cwd, {
          includeStatus: false,
        });
      }
      return {
        ok: true,
        project: name,
        workspaceId: wsId,
        cwd,
        created: !existed,
      };
    },
    async deleteWorkspace(hostId, workspaceId, opts) {
      const host = state.hosts.find((h) => h.id === hostId);
      if (!host) return { ok: false, error: "未找到目标宿主" };
      const trimmed = workspaceId.trim();
      const entry =
        host.workspaceEntries?.find((e) => e.id === trimmed) ??
        host.workspaceEntries?.find(
          (e) =>
            e.isManagedWorktree !== true &&
            (sameWorkspacePath(e.cwd, trimmed) || e.project === trimmed),
        ) ??
        host.workspaceEntries?.find(
          (e) => sameWorkspacePath(e.cwd, trimmed) || e.project === trimmed,
        );
      const targetId = entry?.id ?? trimmed;
      const targetCwd = entry?.cwd;
      const targetProject = entry?.project ?? trimmed;
      const isMainWorkspaceTarget =
        entry?.isManagedWorktree !== true && entry?.isWorktree !== true;

      const matches = (s: SessionItem): boolean => {
        if (s.hostId !== hostId) return false;
        if (s.workspaceId && s.workspaceId === targetId) return true;
        if (targetCwd) {
          if (s.cwd && sameWorkspacePath(s.cwd, targetCwd)) return true;
          if (
            isMainWorkspaceTarget &&
            s.isWorktree &&
            sameWorkspacePath(s.mainRepoRoot ?? s.repoRoot, targetCwd)
          ) {
            return true;
          }
          if (s.cwd) return false;
        }
        return !s.workspaceId && !s.isWorktree && s.project === targetProject;
      };

      const activeSessions = state.sessions.filter(
        (s) => !s.archived && matches(s),
      );
      if (activeSessions.some((s) => isSessionBusyStatus(s.status))) {
        return {
          ok: false,
          error: "该工作区仍有正在运行或待处理的会话，请先停止后再移除",
        };
      }

      const prevSessions = [...state.sessions];
      const archivedSessionIds: string[] = [];
      if (opts?.archiveActiveSessions) {
        const nowTs = Date.now();
        for (const s of activeSessions) {
          if (s.isDraft || isDraftSessionId(s.id) || s.status !== "idle")
            continue;
          const mutable = s as {
            archived: boolean;
            status: SessionItem["status"];
            archivedAtMs?: number;
          };
          mutable.archived = true;
          mutable.status = "archived";
          mutable.archivedAtMs = nowTs;
          delete state.pendingApprovalsBySession[s.id];
          delete state.pendingQuestionsBySession[s.id];
          if (state.queuedMessagesBySession) {
            delete state.queuedMessagesBySession[s.id];
          }
          archivedSessionIds.push(s.id);
        }
        if (archivedSessionIds.length > 0) {
          const transition = reconcileActiveSession(state, {
            affectedSessionIds: new Set(archivedSessionIds),
            prevSessions,
          });
          if (transition.changed && transition.nextActiveSession) {
            transition.nextActiveSession.unread = false;
          }
        }
      }

      const nextEntries = (host.workspaceEntries ?? []).filter(
        (e) => e.id !== targetId && e.cwd !== targetCwd,
      );
      (
        host as { workspaceEntries?: readonly WorkspaceEntry[] }
      ).workspaceEntries = nextEntries;
      host.projects = nextEntries.map((e) => e.project);

      if (targetCwd) {
        delete worktreesByRepo[workspaceGitKey(hostId, targetCwd)];
        const cache = state.worktreesByRepo as Record<
          string,
          WorkspaceGitWorktreesResult
        >;
        delete cache[workspaceGitKey(hostId, targetCwd)];
        pruneWorktreeFromCache(state, hostId, [targetCwd]);
      }

      if (
        state.activeWorkspace &&
        state.activeWorkspace.hostId === hostId &&
        ((targetCwd &&
          (sameWorkspacePath(state.activeWorkspace.cwd, targetCwd) ||
            sameWorkspacePath(state.activeWorkspace.worktreePath, targetCwd))) ||
          (targetProject && state.activeWorkspace.project === targetProject))
      ) {
        state.activeWorkspace = null;
      }

      if (state.draftSession && matches(state.draftSession)) {
        const nextEntry = nextEntries[0];
        delete state.messagesBySession[state.draftSession.id];
        if (nextEntry) {
          const nextDraftId = `draft:${host.id}:${nextEntry.id}`;
          state.draftSession = {
            ...buildNewSession(nextDraftId, host, nextEntry.id),
            isDraft: true,
            title: "新会话",
            updatedLabel: "草稿",
            draftGit: { mode: "local" },
          };
          state.activeWorkspace = {
            hostId: host.id,
            project: nextEntry.project,
            cwd: nextEntry.cwd,
          };
          state.messagesBySession[nextDraftId] = [];
        } else {
          state.draftSession = null;
        }
      } else if (
        targetCwd &&
        state.draftSession &&
        state.draftSession.hostId === hostId &&
        state.draftSession.draftGit?.mode === "existing-worktree" &&
        sameWorkspacePath(state.draftSession.draftGit.worktreePath, targetCwd)
      ) {
        (state.draftSession as { draftGit?: DraftGitConfig }).draftGit = {
          mode: "local",
        };
      }

      emit();
      return { ok: true, archivedSessionIds };
    },
    async checkWorkspacePaths(hostId) {
      const host = state.hosts.find((h) => h.id === hostId);
      if (!host || host.status !== "online" || !host.workspaceEntries) return;
      const nextEntries = host.workspaceEntries.map((entry) => {
        const cached = state.gitStatusByCwd[workspaceGitKey(hostId, entry.cwd)];
        return {
          ...entry,
          pathExists: cached?.pathExists ?? entry.pathExists ?? true,
          isGitRepo: cached?.isGitRepo ?? entry.isGitRepo ?? true,
          isWorktree: cached?.isWorktree ?? entry.isWorktree ?? false,
          branch: cached?.branch ?? entry.branch ?? "main",
        };
      });
      (
        host as { workspaceEntries?: readonly WorkspaceEntry[] }
      ).workspaceEntries = nextEntries;
      emit();
    },
    async refreshWorkspaceGit(hostId, cwd, opts) {
      const trimmedCwd = cwd.trim();
      if (!hostId || !trimmedCwd) return null;
      const host = state.hosts.find((h) => h.id === hostId);
      if (host && host.status !== "online") return null;
      const key = workspaceGitKey(hostId, trimmedCwd);
      const existing = state.gitStatusByCwd[key];
      const nextStatus: WorkspaceGitStatus = existing
        ? {
            ...existing,
            refreshedAt: Date.now(),
          }
        : {
            cwd: trimmedCwd,
            pathExists: true,
            isGitRepo: true,
            repoRoot: trimmedCwd,
            isWorktree: false,
            branch: "main",
            detached: false,
            headSha: "1a2b3c4",
            mergeState: null,
            dirtyCount: 0,
            branches: [{ name: "main", current: true, headSha: "1a2b3c4" }],
            refreshedAt: Date.now(),
          };
      const merged = applyWorkspaceGitStatus(
        state,
        hostId,
        trimmedCwd,
        nextStatus,
        {
          mode: opts?.mode ?? "head",
        },
      );
      emit();
      return structuredClone(merged);
    },
    async checkoutWorkspaceBranch(hostId, cwd, req) {
      const trimmedCwd = cwd.trim();
      const targetBranch = req.branch.trim();
      if (!hostId || !trimmedCwd || !targetBranch) {
        return { ok: false, error: "分支名称不能为空" };
      }
      const busy = state.sessions.some(
        (s) =>
          !s.archived &&
          s.hostId === hostId &&
          s.cwd === trimmedCwd &&
          isSessionBusyStatus(s.status),
      );
      if (busy) {
        return {
          ok: false,
          error: "当前工作区有正在运行的会话，请等待空闲后再切换分支",
          code: "SESSION_BUSY",
        };
      }
      const key = workspaceGitKey(hostId, trimmedCwd);
      const prev = state.gitStatusByCwd[key];
      const prevBranches = prev?.branches ?? [
        { name: prev?.branch || "main", current: true, headSha: prev?.headSha },
      ];
      const hasBranch = prevBranches.some((b) => b.name === targetBranch);
      if (!hasBranch && !req.create) {
        return {
          ok: false,
          error: `分支 ${targetBranch} 不存在`,
          code: "BRANCH_NOT_FOUND",
        };
      }
      const nextBranches = hasBranch
        ? prevBranches.map((b) => ({ ...b, current: b.name === targetBranch }))
        : [
            ...prevBranches.map((b) => ({ ...b, current: false })),
            {
              name: targetBranch,
              current: true,
              headSha: prev?.headSha ?? "new0001",
            },
          ];
      const updated: WorkspaceGitStatus = {
        cwd: trimmedCwd,
        pathExists: true,
        isGitRepo: true,
        repoRoot: prev?.repoRoot ?? trimmedCwd,
        commonDir: prev?.commonDir,
        isWorktree: prev?.isWorktree ?? false,
        branch: targetBranch,
        detached: false,
        headSha: prev?.headSha ?? "new0001",
        mergeState: null,
        dirtyCount: prev?.dirtyCount ?? 0,
        stagedCount: prev?.stagedCount ?? 0,
        unstagedCount: prev?.unstagedCount ?? 0,
        untrackedCount: prev?.untrackedCount ?? 0,
        ahead: 0,
        behind: 0,
        upstream: null,
        branches: nextBranches,
        refreshedAt: Date.now(),
      };
      applyWorkspaceGitStatus(state, hostId, trimmedCwd, updated, {
        mode: "full",
        intentionalCheckout: true,
        checkoutSessionId: req.sessionId,
      });
      emit();
      return { ok: true };
    },
    async listWorkspaceWorktrees(hostId, cwd, opts) {
      const trimmedCwd = cwd.trim();
      if (!hostId || !trimmedCwd) return null;
      const host = state.hosts.find((h) => h.id === hostId);
      if (host && host.status !== "online") return null;

      let bucket = findWorktreeBucket(hostId, trimmedCwd);
      if (!bucket) {
        const cached =
          state.gitStatusByCwd[workspaceGitKey(hostId, trimmedCwd)];
        if (cached && cached.isGitRepo === false) return null;
        const repoRoot = cached?.repoRoot ?? trimmedCwd;
        const cleanRoot = repoRoot.replace(/[/\\]+$/, "");
        bucket = {
          repoRoot,
          managedRoot: `${cleanRoot}/.worktrees`,
          worktrees: [
            {
              path: repoRoot,
              branch: cached?.branch ?? "main",
              headSha: cached?.headSha ?? "1a2b3c4",
              detached: cached?.detached ?? false,
              isMain: true,
              isManaged: false,
              pathExists: cached?.pathExists ?? true,
              dirtyCount: cached?.dirtyCount ?? 0,
              prunable: false,
            },
          ],
        };
        worktreesByRepo[workspaceGitKey(hostId, repoRoot)] = bucket;
      }

      const prevBucket =
        state.worktreesByRepo[workspaceGitKey(hostId, bucket.repoRoot)];
      const prevWorktrees = prevBucket?.worktrees ?? [];
      const skipStatus = opts?.includeStatus === false;

      const worktrees: WorkspaceGitWorktreeEntry[] = bucket.worktrees.map(
        (entry) => {
          const cached =
            state.gitStatusByCwd[workspaceGitKey(hostId, entry.path)];
          const prevEntry = prevWorktrees.find((p) =>
            sameWorkspacePath(p.path, entry.path),
          );
          const { dirtyCount: _dropDirty, ...entryBase } = entry;
          const nextDirtyCount = skipStatus
            ? typeof prevEntry?.dirtyCount === "number"
              ? prevEntry.dirtyCount
              : undefined
            : cached?.dirtyCount !== undefined
              ? cached.dirtyCount
              : entry.dirtyCount;
          return {
            ...entryBase,
            ...(cached
              ? {
                  branch: cached.branch || entry.branch,
                  detached: cached.detached,
                  ...(cached.headSha ? { headSha: cached.headSha } : {}),
                  pathExists: cached.pathExists,
                }
              : {}),
            ...(nextDirtyCount !== undefined
              ? { dirtyCount: nextDirtyCount }
              : {}),
          };
        },
      );

      const result: WorkspaceGitWorktreesResult = {
        repoRoot: bucket.repoRoot,
        managedRoot: bucket.managedRoot,
        worktrees,
        refreshedAt: Date.now(),
      };
      setWorktreesCacheEntry(state, hostId, result);

      const linkedWorktrees = result.worktrees.filter((w) => !w.isMain);
      if (linkedWorktrees.length > 0 && result.repoRoot) {
        const latestHost = state.hosts.find((h) => h.id === hostId);
        if (latestHost?.workspaceEntries) {
          let entriesChanged = false;
          const nextEntries = latestHost.workspaceEntries.map((entry) => {
            const matchedWt = linkedWorktrees.find((w) =>
              sameWorkspacePath(entry.cwd, w.path),
            );
            if (!matchedWt) return entry;
            const nextManaged =
              typeof matchedWt.isManaged === "boolean"
                ? matchedWt.isManaged
                : isLikelyManagedWorktreePath(entry.cwd, result.managedRoot);
            if (
              entry.isWorktree === true &&
              entry.mainRepoRoot === result.repoRoot &&
              entry.isManagedWorktree === nextManaged &&
              entry.isGitRepo === true &&
              (!matchedWt.branch || entry.branch === matchedWt.branch)
            ) {
              return entry;
            }
            entriesChanged = true;
            return {
              ...entry,
              isGitRepo: true,
              isWorktree: true,
              mainRepoRoot: result.repoRoot,
              isManagedWorktree: nextManaged,
              ...(matchedWt.branch ? { branch: matchedWt.branch } : {}),
            };
          });
          if (entriesChanged) {
            (
              latestHost as { workspaceEntries?: readonly WorkspaceEntry[] }
            ).workspaceEntries = nextEntries;
          }
        }
        const mainWs =
          latestHost?.workspaceEntries?.find(
            (e) =>
              e.isWorktree !== true &&
              e.isManagedWorktree !== true &&
              sameWorkspacePath(e.cwd, result.repoRoot),
          ) ??
          latestHost?.workspaceEntries?.find((e) =>
            sameWorkspacePath(e.cwd, result.repoRoot),
          );
        const mainProject =
          mainWs?.project || pathBaseName(result.repoRoot);
        for (const s of state.sessions) {
          if (s.hostId !== hostId || !s.cwd) continue;
          const matchedWt = linkedWorktrees.find((w) =>
            sameWorkspacePath(s.cwd, w.path),
          );
          if (!matchedWt) continue;
          const nextManaged =
            typeof matchedWt.isManaged === "boolean"
              ? matchedWt.isManaged
              : isLikelyManagedWorktreePath(s.cwd, result.managedRoot);
          const mutable = s as {
            isWorktree?: boolean;
            isManagedWorktree?: boolean;
            repoRoot?: string;
            mainRepoRoot?: string;
          };
          mutable.isWorktree = true;
          mutable.repoRoot = result.repoRoot;
          mutable.mainRepoRoot = result.repoRoot;
          mutable.isManagedWorktree = nextManaged;
          if (mainProject) s.project = mainProject;
        }
      }

      emit();
      return result;
    },
    async createWorkspaceWorktree(
      hostId,
      repoCwd,
      opts,
    ): Promise<CreateWorkspaceWorktreeResult> {
      const trimmedCwd = repoCwd.trim();
      if (!hostId || !trimmedCwd) {
        return {
          ok: false,
          code: "INVALID_REQUEST",
          error: "项目路径不能为空",
        };
      }
      const host = state.hosts.find((h) => h.id === hostId);
      if (!host || host.status !== "online") {
        return {
          ok: false,
          code: "NODE_OFFLINE",
          error: "当前主机未连接，请检查主机状态后重试。",
        };
      }

      const rawExisting = opts?.existingBranch?.trim();
      const rawBranch = opts?.branchName?.trim();
      const rawBaseRef = opts?.baseRef?.trim();
      if (rawExisting && rawBranch) {
        return {
          ok: false,
          code: "INVALID_REQUEST",
          error: "不能同时指定新分支名与已有分支",
        };
      }
      if (rawExisting) {
        const branchErr = validateWorktreeBranchName(rawExisting);
        if (branchErr) {
          return {
            ok: false,
            code: "INVALID_BRANCH_NAME",
            error: branchErr,
          };
        }
      } else if (rawBranch) {
        const branchErr = validateWorktreeBranchName(rawBranch);
        if (branchErr) {
          return {
            ok: false,
            code: "INVALID_BRANCH_NAME",
            error: branchErr,
          };
        }
      }

      const cachedInputGit =
        state.gitStatusByCwd[workspaceGitKey(hostId, trimmedCwd)];
      const matchingEntry = host.workspaceEntries?.find((e) =>
        sameWorkspacePath(e.cwd, trimmedCwd),
      );
      if (
        cachedInputGit?.isGitRepo === false ||
        matchingEntry?.isGitRepo === false
      ) {
        return {
          ok: false,
          code: "NOT_GIT_REPO",
          error: "当前目录不是有效的 Git 仓库",
        };
      }

      let bucket = findWorktreeBucket(hostId, trimmedCwd);
      if (!bucket) {
        const resolvedRoot =
          cachedInputGit?.mainRepoRoot?.trim() ||
          cachedInputGit?.repoRoot?.trim() ||
          trimmedCwd;
        const cleanRoot = resolvedRoot.replace(/[/\\]+$/, "");
        bucket = {
          repoRoot: resolvedRoot,
          managedRoot: `${cleanRoot}/.worktrees`,
          worktrees: [
            {
              path: resolvedRoot,
              branch: cachedInputGit?.branch ?? "main",
              headSha: cachedInputGit?.headSha ?? "1a2b3c4",
              detached: cachedInputGit?.detached ?? false,
              isMain: true,
              isManaged: false,
              pathExists: cachedInputGit?.pathExists ?? true,
              dirtyCount: cachedInputGit?.dirtyCount ?? 0,
              prunable: false,
            },
          ],
        };
        worktreesByRepo[workspaceGitKey(hostId, resolvedRoot)] = bucket;
      }

      const repoRoot = bucket.repoRoot;
      const repoKey = workspaceGitKey(hostId, repoRoot);
      const mainGit = state.gitStatusByCwd[repoKey];
      const localBranches = (mainGit?.branches ?? []).filter(
        (b) => !b.isRemote,
      );

      let wtBranch: string;
      let baseRef: string;
      let headSha: string;

      if (rawExisting) {
        const matchedBranch = localBranches.find((b) => b.name === rawExisting);
        const branchKnown =
          Boolean(matchedBranch) ||
          mainGit?.branch === rawExisting ||
          bucket.worktrees.some((w) => w.branch === rawExisting);
        if (!branchKnown) {
          return {
            ok: false,
            code: "BRANCH_NOT_FOUND",
            error: `本地分支 "${rawExisting}" 不存在`,
          };
        }
        const checkedOutInWorktree =
          bucket.worktrees.some(
            (w) => !w.detached && w.branch === rawExisting,
          ) ||
          Boolean(mainGit && !mainGit.detached && mainGit.branch === rawExisting);
        if (checkedOutInWorktree) {
          return {
            ok: false,
            code: "BRANCH_IN_USE",
            error: `分支 "${rawExisting}" 已在另一个 Worktree 中检出`,
          };
        }
        wtBranch = rawExisting;
        baseRef = rawExisting;
        headSha = matchedBranch?.headSha ?? mainGit?.headSha ?? "wt00001";
      } else {
        if (rawBranch) {
          const exists =
            localBranches.some((b) => b.name === rawBranch) ||
            bucket.worktrees.some((w) => w.branch === rawBranch) ||
            mainGit?.branch === rawBranch;
          if (exists) {
            return {
              ok: false,
              code: "BRANCH_EXISTS",
              error: `分支 "${rawBranch}" 已存在`,
            };
          }
          wtBranch = rawBranch;
        } else {
          let candidate = `metis/wt-${mockWtSeq}`;
          mockWtSeq += 1;
          while (
            localBranches.some((b) => b.name === candidate) ||
            bucket.worktrees.some((w) => w.branch === candidate)
          ) {
            candidate = `metis/wt-${mockWtSeq}`;
            mockWtSeq += 1;
          }
          wtBranch = candidate;
        }
        baseRef = rawBaseRef || mainGit?.branch || "main";
        headSha =
          localBranches.find((b) => b.name === baseRef)?.headSha ??
          mainGit?.headSha ??
          "wt00001";
      }

      const baseSlug = slugifyMockWorktreeBranch(
        wtBranch,
        `wt-${mockWtSeq}`,
      );
      let candidateSlug = baseSlug;
      let suffix = 2;
      while (
        bucket.worktrees.some((w) =>
          sameWorkspacePath(w.path, `${bucket!.managedRoot}/${candidateSlug}`),
        )
      ) {
        candidateSlug = `${baseSlug}-${suffix}`;
        suffix += 1;
      }
      const wtPath = `${bucket.managedRoot}/${candidateSlug}`;
      const nowTs = Date.now();

      state.gitStatusByCwd[workspaceGitKey(hostId, wtPath)] = {
        cwd: wtPath,
        pathExists: true,
        isGitRepo: true,
        repoRoot,
        mainRepoRoot: repoRoot,
        isWorktree: true,
        branch: wtBranch,
        detached: false,
        headSha,
        mergeState: null,
        dirtyCount: 0,
        branches: [{ name: wtBranch, current: true, headSha }],
        refreshedAt: nowTs,
      };

      if (!rawExisting) {
        if (mainGit) {
          const existingBranches = mainGit.branches ?? [];
          if (!existingBranches.some((b) => b.name === wtBranch)) {
            state.gitStatusByCwd[repoKey] = {
              ...mainGit,
              branches: [
                ...existingBranches,
                { name: wtBranch, current: false, headSha },
              ],
              refreshedAt: nowTs,
            };
          }
        } else {
          state.gitStatusByCwd[repoKey] = {
            cwd: repoRoot,
            pathExists: true,
            isGitRepo: true,
            repoRoot,
            mainRepoRoot: repoRoot,
            isWorktree: false,
            branch: baseRef,
            detached: false,
            headSha,
            mergeState: null,
            dirtyCount: 0,
            branches: [
              { name: baseRef, current: true, headSha },
              { name: wtBranch, current: false, headSha },
            ],
            refreshedAt: nowTs,
          };
        }
      }

      bucket.worktrees.push({
        path: wtPath,
        branch: wtBranch,
        headSha,
        detached: false,
        isMain: false,
        isManaged: true,
        pathExists: true,
        dirtyCount: 0,
        prunable: false,
      });
      setWorktreesCacheEntry(state, hostId, {
        repoRoot: bucket.repoRoot,
        managedRoot: bucket.managedRoot,
        worktrees: bucket.worktrees,
        refreshedAt: nowTs,
      });
      emit();

      return {
        ok: true,
        worktreePath: wtPath,
        branch: wtBranch,
        baseRef,
        repoRoot,
      };
    },
    async discoverHostWorktrees(hostIds) {
      if (hostIds !== undefined && hostIds.length === 0) return;
      const hostFilter = hostIds ? new Set(hostIds) : null;
      const targetHosts = state.hosts.filter(
        (h) =>
          h.status === "online" &&
          h.lifecycle !== "hidden" &&
          (!hostFilter || hostFilter.has(h.id)),
      );
      if (targetHosts.length === 0) return;

      await Promise.all(
        targetHosts.map(async (targetHost) => {
          const hostId = targetHost.id;
          const entriesBefore = targetHost.workspaceEntries ?? [];
          const needsPathCheck = entriesBefore.some(
            (e) =>
              Boolean(e.cwd?.trim()) &&
              !e.isWorktree &&
              !e.isManagedWorktree &&
              e.isGitRepo === undefined,
          );
          if (needsPathCheck) {
            let checkPromise = inFlightPathChecks.get(hostId);
            if (!checkPromise) {
              checkPromise = extraActions
                .checkWorkspacePaths(hostId)
                .finally(() => {
                  inFlightPathChecks.delete(hostId);
                });
              inFlightPathChecks.set(hostId, checkPromise);
            }
            await checkPromise;
          }

          const latestHost = state.hosts.find((h) => h.id === hostId);
          if (!latestHost || latestHost.status !== "online") return;

          const seenCwds = new Set<string>();
          const candidateCwds: string[] = [];
          for (const entry of latestHost.workspaceEntries ?? []) {
            const cwd = entry.cwd?.trim();
            if (!cwd) continue;
            if (
              entry.isGitRepo === false ||
              entry.pathExists === false ||
              entry.isWorktree === true ||
              entry.isManagedWorktree === true
            ) {
              continue;
            }
            const norm = normalizeWorkspacePath(cwd);
            if (!norm || seenCwds.has(norm)) continue;
            seenCwds.add(norm);
            candidateCwds.push(cwd);
          }

          await runMockBoundedConcurrency(candidateCwds, 4, async (cwd) => {
            const key = workspaceGitKey(hostId, cwd);
            let pending = inFlightDiscoverWorktrees.get(key);
            if (!pending) {
              pending = extraActions
                .listWorkspaceWorktrees(hostId, cwd, { includeStatus: false })
                .finally(() => {
                  inFlightDiscoverWorktrees.delete(key);
                });
              inFlightDiscoverWorktrees.set(key, pending);
            }
            await pending;
          });
        }),
      );
    },
    async removeWorkspaceWorktree(hostId, worktreePath, opts) {
      const trimmedPath = worktreePath.trim();
      if (!hostId || !trimmedPath) {
        return { ok: false, error: "Worktree 路径不能为空" };
      }

      const normalizedTarget = normalizeWorkspacePath(trimmedPath);
      const matchesTarget = (s: SessionItem): boolean =>
        s.hostId === hostId &&
        Boolean(s.cwd) &&
        normalizeWorkspacePath(s.cwd) === normalizedTarget;

      const activeWtSessions = state.sessions.filter(
        (s) => !s.archived && matchesTarget(s),
      );
      if (activeWtSessions.some((s) => isSessionBusyStatus(s.status))) {
        return {
          ok: false,
          code: "SESSION_ACTIVE",
          error: "该 Worktree 下仍有运行中或待处理的会话，请先停止后再清理",
        };
      }

      const prefix = `${hostId}::`;
      let matchedBucket: MockRepoWorktreesState | undefined;
      let matchedIdx = -1;
      for (const [k, bucket] of Object.entries(worktreesByRepo)) {
        if (!k.startsWith(prefix)) continue;
        const idx = bucket.worktrees.findIndex(
          (w) => normalizeWorkspacePath(w.path) === normalizedTarget,
        );
        if (idx >= 0) {
          matchedBucket = bucket;
          matchedIdx = idx;
          break;
        }
      }

      if (!matchedBucket || matchedIdx < 0) {
        return {
          ok: false,
          code: "WORKTREE_NOT_FOUND",
          error: "未找到指定的 Git Worktree",
        };
      }

      const entry = matchedBucket.worktrees[matchedIdx]!;
      if (entry.isMain) {
        return {
          ok: false,
          code: "MAIN_WORKTREE_FORBIDDEN",
          error: "不允许移除主仓库目录",
        };
      }
      if (!entry.isManaged && !opts?.allowExternal) {
        return {
          ok: false,
          code: "UNMANAGED_WORKTREE",
          error: "仅允许清理 Metis 托管目录内的 Worktree，外部 Worktree 需显式确认",
        };
      }

      const cachedGit =
        state.gitStatusByCwd[workspaceGitKey(hostId, entry.path)];
      const dirtyCount = cachedGit?.dirtyCount ?? entry.dirtyCount ?? 0;
      if (dirtyCount > 0 && !opts?.force) {
        return {
          ok: false,
          code: "DIRTY_WORKTREE",
          error: `Worktree 包含 ${dirtyCount} 处未提交改动，请确认后强制清理`,
          dirtyCount,
        };
      }

      matchedBucket.worktrees.splice(matchedIdx, 1);
      pruneWorktreeFromCache(state, hostId, [
        worktreePath,
        trimmedPath,
        entry.path,
      ]);

      delete state.gitStatusByCwd[workspaceGitKey(hostId, worktreePath)];
      delete state.gitStatusByCwd[workspaceGitKey(hostId, trimmedPath)];
      delete state.gitStatusByCwd[workspaceGitKey(hostId, entry.path)];
      for (const key of Object.keys(state.gitStatusByCwd)) {
        if (!key.startsWith(prefix)) continue;
        if (
          normalizeWorkspacePath(key.slice(prefix.length)) === normalizedTarget
        ) {
          delete state.gitStatusByCwd[key];
        }
      }

      let branchDeleted: boolean | undefined;
      if (opts?.deleteBranch && entry.branch) {
        branchDeleted = true;
        const mainKey = workspaceGitKey(hostId, matchedBucket.repoRoot);
        const mainGit = state.gitStatusByCwd[mainKey];
        if (mainGit?.branches) {
          state.gitStatusByCwd[mainKey] = {
            ...mainGit,
            branches: mainGit.branches.filter((b) => b.name !== entry.branch),
            refreshedAt: Date.now(),
          };
        }
      }

      const prevSessions = [...state.sessions];
      const archivedSessionIds: string[] = [];
      if (opts?.archiveSessions !== false) {
        const nowTs = Date.now();
        for (const s of activeWtSessions) {
          if (s.isDraft || isDraftSessionId(s.id) || s.status !== "idle") {
            continue;
          }
          const mutable = s as {
            archived: boolean;
            status: SessionItem["status"];
            archivedAtMs?: number;
            cwdExists?: boolean;
          };
          mutable.archived = true;
          mutable.status = "archived";
          mutable.archivedAtMs = nowTs;
          mutable.cwdExists = false;
          delete state.pendingApprovalsBySession[s.id];
          delete state.pendingQuestionsBySession[s.id];
          if (state.queuedMessagesBySession) {
            delete state.queuedMessagesBySession[s.id];
          }
          archivedSessionIds.push(s.id);
        }
        if (archivedSessionIds.length > 0) {
          const transition = reconcileActiveSession(state, {
            affectedSessionIds: new Set(archivedSessionIds),
            prevSessions,
          });
          if (transition.changed && transition.nextActiveSession) {
            transition.nextActiveSession.unread = false;
          }
        }
      }
      for (const s of state.sessions) {
        if (
          s.hostId === hostId &&
          Boolean(s.cwd) &&
          (normalizeWorkspacePath(s.cwd) === normalizedTarget ||
            sameWorkspacePath(s.cwd, entry.path))
        ) {
          (s as { cwdExists?: boolean }).cwdExists = false;
        }
      }

      const hostForStale = state.hosts.find((h) => h.id === hostId);
      if (hostForStale?.workspaceEntries) {
        const nextEntries = hostForStale.workspaceEntries.filter(
          (e) =>
            !e.cwd ||
            (normalizeWorkspacePath(e.cwd) !== normalizedTarget &&
              !sameWorkspacePath(e.cwd, entry.path)),
        );
        if (nextEntries.length !== hostForStale.workspaceEntries.length) {
          (
            hostForStale as { workspaceEntries?: readonly WorkspaceEntry[] }
          ).workspaceEntries = nextEntries;
          hostForStale.projects = Array.from(
            new Set(nextEntries.map((e) => e.project)),
          );
        }
      }

      if (
        state.draftSession &&
        state.draftSession.hostId === hostId &&
        Boolean(state.draftSession.cwd) &&
        normalizeWorkspacePath(state.draftSession.cwd) === normalizedTarget
      ) {
        const host = state.hosts.find((h) => h.id === hostId);
        const nextEntry = host?.workspaceEntries?.find(
          (e) => normalizeWorkspacePath(e.cwd) !== normalizedTarget,
        );
        delete state.messagesBySession[state.draftSession.id];
        if (host && nextEntry) {
          const nextDraftId = `draft:${host.id}:${nextEntry.id}`;
          state.draftSession = {
            ...buildNewSession(nextDraftId, host, nextEntry.id),
            isDraft: true,
            title: "新会话",
            updatedLabel: "草稿",
            draftGit: { mode: "local" },
          };
          state.messagesBySession[nextDraftId] = [];
        } else {
          state.draftSession = null;
        }
      } else if (
        state.draftSession &&
        state.draftSession.hostId === hostId &&
        state.draftSession.draftGit?.mode === "existing-worktree" &&
        state.draftSession.draftGit.worktreePath &&
        (normalizeWorkspacePath(state.draftSession.draftGit.worktreePath) ===
          normalizedTarget ||
          sameWorkspacePath(
            state.draftSession.draftGit.worktreePath,
            entry.path,
          ))
      ) {
        (state.draftSession as { draftGit?: DraftGitConfig }).draftGit = {
          mode: "local",
        };
      }

      emit();
      const trimmedCwd = opts?.cwd?.trim();
      if (trimmedCwd) {
        void extraActions.refreshWorkspaceGit(hostId, trimmedCwd, {
          mode: "full",
          includeBranches: true,
        });
      }

      return {
        ok: true,
        removedPath: entry.path,
        ...(entry.branch ? { branch: entry.branch } : {}),
        ...(branchDeleted !== undefined ? { branchDeleted } : {}),
        archivedSessionIds,
      };
    },
    acknowledgeBranchDrift(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (!target) return;
      const mutable = target as {
        baselineBranch?: string;
        branchDrift?: BranchDriftInfo | null;
      };
      if (target.branch) mutable.baselineBranch = target.branch;
      mutable.branchDrift = null;
      emit();
    },
    async selectModel(_nodeId, provider, model, reasoningEffort, sessionId) {
      const sid = sessionId ?? state.activeSessionId ?? state.draftSession?.id;
      const target =
        (sid && state.draftSession?.id === sid
          ? state.draftSession
          : undefined) ??
        (sid ? state.sessions.find((s) => s.id === sid) : undefined);
      if (target?.archived) {
        return false;
      }
      if (target) {
        const modelChanged =
          target.provider !== provider || target.model !== model;
        target.provider = provider;
        target.model = model;
        if (reasoningEffort) target.effort = reasoningEffort;
        else if (modelChanged) target.effort = undefined;
        if (target.isDraft) {
          const hostRoles = state.rolesByNode?.[target.hostId] ?? [];
          const draftRole = findRoleSpecById(
            hostRoles,
            target.roleId ?? resolveDefaultRoleId(hostRoles),
          );
          const fallbackDefaults = resolveDefaultModelSelection(
            state,
            target.hostId,
          );
          target.draftModelOverridden = !isMatchingRolePresetSelection({
            role: draftRole,
            models: state.modelCatalogByNode[target.hostId] ?? [],
            activeProvider: fallbackDefaults.provider,
            activeModel: fallbackDefaults.model,
            effortByModel: state.effortByModel,
            selection: {
              provider,
              model,
              effort: target.effort,
            },
          });
        }
      }
      if (reasoningEffort)
        state.effortByModel[`${provider}/${model}`] = reasoningEffort;
      emit();
      return true;
    },
    async setDefaultModel(nodeId, selection) {
      if (!state.defaultModelByNode) state.defaultModelByNode = {};
      state.defaultModelByNode[nodeId] = selection ? { ...selection } : null;
      if (
        state.draftSession &&
        state.draftSession.hostId === nodeId &&
        !state.draftSession.draftModelOverridden
      ) {
        syncDraftSessionWithRolePreset(state, nodeId);
      }
      emit();
      return true;
    },
    async saveProviderConfig(nodeId, input) {
      const list = state.providersByNode[nodeId] ?? [];
      state.providersByNode[nodeId] = list.map((p) => {
        if (
          p.settingsNs !== input.settingsNs ||
          p.settingsPath.join(".") !== input.settingsPath.join(".")
        )
          return p;
        const hasKey = input.unsetApiKey
          ? false
          : input.apiKey
            ? true
            : p.hasKey;
        return {
          ...p,
          hasKey,
          baseURL:
            input.baseURL !== undefined
              ? input.baseURL.trim() || undefined
              : p.baseURL,
        };
      });
      const cat = state.modelCatalogByNode[nodeId] ?? [];
      const provKey = state.providersByNode[nodeId]?.find(
        (p) =>
          p.settingsNs === input.settingsNs &&
          p.settingsPath.join(".") === input.settingsPath.join("."),
      );
      if (provKey) {
        state.modelCatalogByNode[nodeId] = cat.map((m) =>
          m.provider === provKey.provider
            ? { ...m, configured: provKey.hasKey }
            : m,
        );
      }
      emit();
      return { ok: true };
    },
    async updateSettingsNamespace(
      nodeId,
      namespace,
      values,
      _expectedRevision,
    ) {
      const list =
        state.settingsByNode[nodeId] ?? buildNodeSettingsSchemas(nodeId);
      const target = list.find((s) => s.namespace === namespace);
      if (target) {
        target.values = { ...target.values, ...structuredClone(values) };
        target.revision = (target.revision ?? 0) + 1;
      }
      state.settingsByNode[nodeId] = list;
      emit();
    },
    async updateHubConfig(patch) {
      if (patch.hubUrl !== undefined) {
        state.hubUrl = patch.hubUrl.trim();
        state.hubConnected = Boolean(state.hubUrl);
      }
      if (patch.deviceLabel !== undefined) {
        state.deviceLabel = patch.deviceLabel.trim();
      }
      if (patch.directNodes !== undefined) {
        state.directNodes = patch.directNodes.map((n, i) => ({
          id: n.id ?? `direct-${i + 1}`,
          label: n.label,
          url: n.url,
        }));
      }
      emit();
    },
    async setZoomFactor(zoom) {
      state.zoomFactor = Math.min(
        2,
        Math.max(0.75, Math.round(zoom * 100) / 100),
      );
      emit();
    },
    async setThemePreference(theme) {
      state.themePreference = theme;
      emit();
    },
    async setDefaultDensity(density) {
      state.defaultDensity = density;
      emit();
    },
    async hideHost(hostId) {
      if (!state.hiddenHostIds.includes(hostId))
        state.hiddenHostIds.push(hostId);
      const host = state.hosts.find((h) => h.id === hostId);
      if (host) host.lifecycle = "hidden";
      emit();
    },
    async unhideHost(hostId) {
      state.hiddenHostIds = state.hiddenHostIds.filter((id) => id !== hostId);
      const host = state.hosts.find((h) => h.id === hostId);
      if (host) host.lifecycle = "active";
      emit();
    },
    async removeHost(hostId) {
      state.hosts = state.hosts.filter((h) => h.id !== hostId);
      state.hiddenHostIds = state.hiddenHostIds.filter((id) => id !== hostId);
      for (const s of state.sessions) {
        if (s.hostId === hostId) {
          delete state.pendingApprovalsBySession[s.id];
          delete state.pendingQuestionsBySession[s.id];
        }
      }
      state.sessions = state.sessions.filter((s) => s.hostId !== hostId);
      if (state.draftSession?.hostId === hostId) {
        delete state.messagesBySession[state.draftSession.id];
        state.draftSession = null;
      }
      const hostPrefix = `${hostId}::`;
      for (const key of Object.keys(worktreesByRepo)) {
        if (key.startsWith(hostPrefix)) {
          delete worktreesByRepo[key];
        }
      }
      purgeHostWorktreesFromCache(state, hostId);
      if (
        state.activeSessionId &&
        !state.sessions.some((s) => s.id === state.activeSessionId)
      ) {
        state.activeSessionId =
          state.sessions.find((s) => !s.archived)?.id ?? null;
      }
      emit();
    },
    dismissError() {
      state.lastError = null;
      state.hubError = null;
      state.scopedErrors = [];
      emit();
    },
    dismissSessionError(sessionId) {
      if (state.sessionErrorsBySession?.[sessionId]) {
        delete state.sessionErrorsBySession[sessionId];
      }
      if (state.scopedErrors) {
        state.scopedErrors = state.scopedErrors.filter(
          (e) => e.sessionId !== sessionId,
        );
      }
      if (state.activeSessionId === sessionId) {
        state.lastError = null;
      }
      emit();
    },
    async getWorkspaceDiff(nodeId, workspaceId, opts) {
      const sid = opts?.sessionId ?? (state.activeSessionId || undefined);
      const effectiveNodeId =
        opts?.hostId || nodeId || state.activeWorkspace?.hostId || "local";
      const project =
        workspaceId ??
        state.sessions.find((s) => s.id === sid)?.project ??
        state.activeWorkspace?.project ??
        "metis";
      const allFiles = getMockWorkspaceDiff(effectiveNodeId, project).map(
        (file, index) => ({
          ...file,
          fileIndex: index,
        }),
      );
      let selected = allFiles;
      if (opts?.path) {
        selected = allFiles.filter((f) => f.path === opts.path);
      } else if (opts?.fileIndex !== undefined) {
        const byIdx = allFiles[opts.fileIndex];
        selected = byIdx ? [byIdx] : [];
      }
      const files = opts?.summaryOnly
        ? selected.map((f) => ({ ...f, hunks: [], hunksLoaded: false }))
        : selected.map((f) => ({ ...f, hunksLoaded: true }));
      const scope =
        opts?.mode ?? (opts?.seq !== undefined ? "turn" : "working-tree");
      return {
        scope,
        baseSha: "mock123",
        ...(scope === "turn" && opts?.seq !== undefined
          ? { turnSeq: opts.seq }
          : {}),
        isGitRepo: true,
        files,
      };
    },
    async getWorkspaceFiles(nodeId, dir, sessionId, opts) {
      const sid = sessionId ?? (state.activeSessionId || undefined);
      const effectiveNodeId =
        opts?.hostId || nodeId || state.activeWorkspace?.hostId || "local";
      const project =
        state.sessions.find((s) => s.id === sid)?.project ??
        state.activeWorkspace?.project ??
        "metis";
      if (opts?.recursive) {
        return searchMockWorkspaceFiles(effectiveNodeId, project, {
          query: opts.query,
          limit: opts.limit,
          filesOnly: opts.filesOnly,
        }).entries;
      }
      const trimmed =
        typeof dir === "string" ? dir.trim().replace(/^\/+|\/+$/g, "") : "";
      return getMockWorkspaceFiles(
        effectiveNodeId,
        !trimmed || trimmed === "." ? project : trimmed,
      );
    },
    async searchWorkspaceFiles(nodeId, sessionId, opts) {
      const self = this as Partial<RendererBridge> | undefined;
      if (
        self &&
        typeof self.getWorkspaceFiles === "function" &&
        self.getWorkspaceFiles !== extraActions.getWorkspaceFiles
      ) {
        const entries = await self.getWorkspaceFiles(nodeId, "", sessionId, {
          ...opts,
          recursive: true,
        });
        return { entries, truncated: false };
      }
      const sid = sessionId ?? (state.activeSessionId || undefined);
      const effectiveNodeId =
        opts?.hostId || nodeId || state.activeWorkspace?.hostId || "local";
      const project =
        state.sessions.find((s) => s.id === sid)?.project ??
        state.activeWorkspace?.project ??
        "metis";
      return searchMockWorkspaceFiles(effectiveNodeId, project, {
        query: opts?.query,
        limit: opts?.limit,
        filesOnly: opts?.filesOnly,
      });
    },
    async readWorkspaceFile(nodeId, path, _sessionId, opts) {
      const effectiveNodeId =
        opts?.hostId || nodeId || state.activeWorkspace?.hostId || "local";
      return mockFiles.readFile(effectiveNodeId, path);
    },
    async readWorkspaceFileDetail(nodeId, path, sessionId, opts) {
      const self = this as Partial<RendererBridge> | undefined;
      if (
        self &&
        typeof self.readWorkspaceFile === "function" &&
        self.readWorkspaceFile !== extraActions.readWorkspaceFile
      ) {
        const text = await self.readWorkspaceFile(
          nodeId,
          path,
          sessionId,
          opts,
        );
        if (text === null) return null;
        const size =
          typeof TextEncoder !== "undefined"
            ? new TextEncoder().encode(text).byteLength
            : text.length;
        return {
          path,
          text,
          binary: false,
          truncated: false,
          size,
          ...(isSvgFilePath(path) ? { mimeType: "image/svg+xml" } : {}),
        };
      }
      const effectiveNodeId =
        opts?.hostId || nodeId || state.activeWorkspace?.hostId || "local";
      return mockFiles.readFileDetail(effectiveNodeId, path);
    },
    async writeWorkspaceFile(nodeId, req, opts) {
      const effectiveNodeId =
        opts?.hostId || nodeId || state.activeWorkspace?.hostId || "local";
      const effectiveCwd =
        req.cwd?.trim() ||
        state.activeWorkspace?.worktreePath ||
        state.activeWorkspace?.cwd ||
        "~/project/metis";
      const host = state.hosts.find((h) => h.id === effectiveNodeId);
      if (host?.status === "offline") {
        return {
          ok: false,
          code: "NOT_CONNECTED",
          error: "当前主机离线，无法保存文件",
        };
      }
      const res = await mockFiles.writeFile(effectiveNodeId, {
        ...req,
        cwd: effectiveCwd,
      });
      if (res.ok) {
        bumpDiffRevision(state, effectiveNodeId, effectiveCwd);
        emit();
      }
      return res;
    },
    async readHostFile(nodeId, path) {
      const effectiveNodeId =
        nodeId || state.activeWorkspace?.hostId || "local";
      return readMockHostFile(effectiveNodeId, path);
    },
    async listHostFiles(nodeId, dir) {
      const effectiveNodeId =
        nodeId || state.activeWorkspace?.hostId || "local";
      return listMockHostFiles(effectiveNodeId, dir);
    },
    async reconnectHost(hostId) {
      const host = state.hosts.find((h) => h.id === hostId);
      if (host) host.status = "online";
      emit();
    },
    async resyncHost(hostId) {
      const host = state.hosts.find((h) => h.id === hostId);
      if (host && host.status !== "online") host.status = "online";
      emit();
    },
    async refreshWorkbench() {
      emit();
    },
    async copyPublicKey() {
      await writeClipboardText(state.publicKeyPem ?? state.identityFingerprint);
      return true;
    },
  };
  return extraActions;
}
