import {
  bumpDiffRevision,
  clearSessionUnreadOnSelect,
  diffRevisionKey,
  normalizeWorkspaceDiff,
  normalizeWorkspaceFileDetail,
  normalizeWorkspaceFiles,
  normalizeWorkspaceFilesResponse,
  normalizeWorkspaceFileText,
} from "./dsh-normalizers";
import type { AcpSessionPoller } from "./electron-acp";
import {
  applyPublicConfig,
  hydrateNodeModelsAndSettings,
} from "./electron-hydrate";
import {
  safeInvoke,
  type CoordinatorSnapshot,
  type ElectronDesktopApi,
  type ElectronIpcResult,
} from "./electron-ipc-types";
import { createElectronProviderActions } from "./electron-provider-actions";
import { formatUserError } from "./error-messages";
import {
  isLikelyManagedWorktreePath,
  normalizeWorkspacePath,
  pathBaseName,
  resolveMainRepoRootFromGit,
  sameWorkspacePath,
  workspaceGitKey,
  workspacePathKey,
} from "./path-utils";
import {
  clearHostErrorsOnState,
  clearSessionErrorsOnState,
  getAttachedScopedErrorStore,
  recordScopedErrorOnState,
  resolveActiveViewScope,
  type ScopedErrorScope,
} from "./scoped-error-store";
import {
  alignEffortForModelCatalogEntry,
  findRoleSpecById,
  isMatchingRolePresetSelection,
  resolveDefaultModelSelection,
  resolveDefaultRoleId,
  syncDraftSessionWithRolePreset,
} from "./role-preset-utils";
import {
  emitInfoToast,
  isDraftSessionId,
  pruneWorktreeFromCache,
  purgeHostWorktreesFromCache,
  reconcileActiveSession,
  setWorktreesCacheEntry,
  upsertWorktreeCacheEntry,
  writeClipboardText,
  type ReconcileActiveSessionResult,
} from "./snapshot-utils";
import {
  createDefaultSessionRuntimeRegistry,
  resolveSessionRuntimeCapabilities,
  type SessionRuntimeRegistry,
} from "./session-runtime";
import {
  collectSubagentDescendantIds,
  isSubtreeBusy,
} from "./session-tree";
import type {
  ArchiveSessionResult,
  BranchDriftInfo,
  CreateSessionOptions,
  CreateWorkspaceWorktreeResult,
  DesktopSnapshot,
  DraftGitConfig,
  HostNode,
  RendererBridge,
  SessionItem,
  WorkspaceEntry,
  WorkspaceGitStatus,
  WorkspaceGitWorktreesResult,
} from "./types";

export { diffRevisionKey, normalizeWorkspacePath, workspaceGitKey };

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;
const pathBase = (p: string): string => pathBaseName(p) || p;

const INVALID_GIT_BRANCH_CHARS = /[\s~^:?*[\\]/;

export function validateWorktreeBranchName(raw: string): string | null {
  const name = raw.trim();
  if (!name) return null;
  if (name.length > 200) {
    return "Worktree 分支名过长（最多 200 个字符）";
  }
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      return `无效的 Git 分支名「${name}」，不能包含控制字符`;
    }
  }
  if (
    name.startsWith("-") ||
    name === "@" ||
    name.startsWith("/") ||
    name.endsWith("/") ||
    name.startsWith(".") ||
    name.endsWith(".") ||
    name.includes("..") ||
    name.includes("//") ||
    name.includes("@{") ||
    INVALID_GIT_BRANCH_CHARS.test(name)
  ) {
    return `无效的 Git 分支名「${name}」，请避免空白、..、@{、特殊符号或以 - / . 开头结尾`;
  }
  for (const seg of name.split("/")) {
    if (
      !seg ||
      seg.startsWith(".") ||
      seg.endsWith(".") ||
      seg.endsWith(".lock")
    ) {
      return `无效的 Git 分支名「${name}」，分支路径段不能以 . 开头/结尾或以 .lock 结尾`;
    }
  }
  return null;
}

function formatWorktreeCreateError(
  code: string | undefined,
  rawErr: string | undefined,
): string {
  if (rawErr && rawErr.trim()) return formatUserError(rawErr);
  switch (code) {
    case "BRANCH_IN_USE":
      return "该分支已在另一个 Worktree 中检出";
    case "BRANCH_NOT_FOUND":
      return "指定的本地分支不存在";
    case "BRANCH_EXISTS":
      return "同名分支已存在，请换一个分支名";
    case "NOT_GIT_REPO":
      return "当前目录不是有效的 Git 仓库";
    case "INVALID_BRANCH_NAME":
      return "无效的 Git 分支名";
    case "NODE_OFFLINE":
      return "当前主机未连接，请检查主机状态后重试。";
    default:
      return "创建 Git Worktree 失败";
  }
}

async function runWithBoundedConcurrency<T>(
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

export function formatDisplayBranch(status: WorkspaceGitStatus): string {
  if (!status.isGitRepo) return "";
  const raw = status.branch.trim();
  if (status.detached) {
    if (raw && raw.startsWith("detached")) return raw;
    const sha = status.headSha?.trim();
    return sha ? `detached@${sha.slice(0, 7)}` : raw || "detached";
  }
  return raw;
}

type MutableSessionGitFields = {
  isWorktree?: boolean;
  isManagedWorktree?: boolean;
  repoRoot?: string;
  mainRepoRoot?: string;
  baselineBranch?: string;
  branchDrift?: BranchDriftInfo | null;
};

type MutableSessionArchiveFields = {
  archived: boolean;
  status: SessionItem["status"];
  archivedAtMs?: number;
  cwdExists?: boolean;
};

type MutableHostWorkspaceField = {
  workspaceEntries?: readonly WorkspaceEntry[];
};

export function isSessionBusyStatus(status: SessionItem["status"]): boolean {
  return status === "running" || status === "approval" || status === "question";
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function archiveExternalSessionsForCleanup(params: {
  readonly state: DesktopSnapshot;
  readonly hostId: string;
  readonly sessions: readonly SessionItem[];
  readonly runtimeRegistry: SessionRuntimeRegistry;
  readonly onActiveSessionTransition?: (
    result: ReconcileActiveSessionResult,
  ) => void;
  readonly reconcile?: boolean;
  readonly markCwdMissing?: boolean;
  readonly now?: () => number;
}): Promise<string[]> {
  const {
    state,
    hostId,
    sessions,
    runtimeRegistry,
    onActiveSessionTransition,
    reconcile = true,
    markCwdMissing = false,
    now = () => Date.now(),
  } = params;
  const candidateIds = new Set(sessions.map((s) => s.id));
  const targets: SessionItem[] = [];
  const seen = new Set<string>();
  for (const s of sessions) {
    const adapter = runtimeRegistry.adapterForSession(s.id, s);
    if (adapter.id === "dsh" || seen.has(s.id)) continue;
    if (
      s.origin === "subagent" &&
      s.parentSessionId &&
      candidateIds.has(s.parentSessionId)
    ) {
      continue;
    }
    seen.add(s.id);
    targets.push(s);
  }
  if (targets.length === 0) return [];

  const prevSessions = [...state.sessions];
  const archivedIds: string[] = [];
  const archivedIdSet = new Set<string>();
  for (const s of targets) {
    const adapter = runtimeRegistry.adapterForSession(s.id, s);
    const descendantIds = collectSubagentDescendantIds(state.sessions, s.id);
    let archivedAtMs: number | undefined;
    const { result: res, archivedDescendantIds } = await adapter.archiveTree(
      s.hostId || hostId,
      s.id,
      descendantIds,
    );
    const resData =
      res?.data && isRec(res.data) ? res.data : undefined;
    const errCode = res?.code ?? (resData ? str(resData.code) : undefined);
    if (
      res &&
      (!res.ok || resData?.ok === false) &&
      errCode !== "SESSION_NOT_FOUND" &&
      errCode !== "NOT_FOUND" &&
      errCode !== "UNSUPPORTED_METHOD"
    ) {
      continue;
    }
    if (
      errCode === "SESSION_NOT_FOUND" ||
      errCode === "NOT_FOUND" ||
      errCode === "UNSUPPORTED_METHOD"
    ) {
      adapter.stopTracking?.([s.id, ...descendantIds]);
    }
    const resSession =
      resData && isRec(resData.session) ? resData.session : undefined;
    if (
      typeof resSession?.archivedAtMs === "number" &&
      Number.isFinite(resSession.archivedAtMs)
    ) {
      archivedAtMs = resSession.archivedAtMs;
    }
    const effectiveArchivedAt = archivedAtMs ?? now();
    const affectedIds = new Set<string>([
      s.id,
      ...descendantIds,
      ...archivedDescendantIds,
    ]);
    for (const item of state.sessions) {
      if (!affectedIds.has(item.id)) continue;
      const mutable = item as MutableSessionArchiveFields;
      mutable.archived = true;
      mutable.status = "archived";
      mutable.archivedAtMs = effectiveArchivedAt;
      if (markCwdMissing) {
        mutable.cwdExists = false;
      }
      if (item.telemetry) {
        (item.telemetry as { backgroundJobs: number }).backgroundJobs = 0;
      }
    }
    for (const id of affectedIds) {
      delete state.pendingApprovalsBySession[id];
      delete state.pendingQuestionsBySession[id];
      if (state.queuedMessagesBySession) {
        delete state.queuedMessagesBySession[id];
      }
      if (!archivedIdSet.has(id)) {
        archivedIdSet.add(id);
        archivedIds.push(id);
      }
    }
  }

  if (reconcile && archivedIds.length > 0) {
    const transition = reconcileActiveSession(state, {
      affectedSessionIds: archivedIdSet,
      prevSessions,
    });
    if (transition.changed) {
      if (transition.nextActiveSession) {
        clearSessionUnreadOnSelect(state.sessions, transition.nextActiveSession);
      }
      onActiveSessionTransition?.(transition);
    }
  }

  return archivedIds;
}

function findMainWorkspaceEntry(
  host: HostNode | undefined,
  mainRepoRoot: string,
): WorkspaceEntry | undefined {
  const entries = host?.workspaceEntries;
  if (!entries || entries.length === 0) return undefined;
  return (
    entries.find(
      (e) => !e.isWorktree && sameWorkspacePath(e.cwd, mainRepoRoot),
    ) ?? entries.find((e) => sameWorkspacePath(e.cwd, mainRepoRoot))
  );
}

export function applyWorkspaceGitStatus(
  state: DesktopSnapshot,
  hostId: string,
  cwd: string,
  incoming: WorkspaceGitStatus,
  opts?: {
    readonly mode?: "head" | "full";
    readonly intentionalCheckout?: boolean;
    readonly checkoutSessionId?: string;
    readonly now?: () => number;
  },
): WorkspaceGitStatus {
  const now = opts?.now ? opts.now() : Date.now();
  const mode = opts?.mode ?? "head";
  const key = workspaceGitKey(hostId, cwd);
  const prev = state.gitStatusByCwd[key];
  const branchChanged = prev
    ? prev.branch !== incoming.branch ||
      prev.detached !== incoming.detached ||
      (prev.detached && prev.headSha !== incoming.headSha)
    : false;

  const effectiveCwd = incoming.cwd || cwd;
  const prevMainFallback =
    prev?.mainRepoRoot ??
    (prev?.repoRoot && !sameWorkspacePath(prev.repoRoot, effectiveCwd)
      ? prev.repoRoot
      : undefined);
  const resolvedMainRepoRoot = resolveMainRepoRootFromGit(
    { ...incoming, cwd: effectiveCwd },
    prevMainFallback,
  );

  const merged: WorkspaceGitStatus = {
    ...incoming,
    cwd: effectiveCwd,
    ...(resolvedMainRepoRoot ? { mainRepoRoot: resolvedMainRepoRoot } : {}),
    refreshedAt: incoming.refreshedAt || now,
    ...(mode === "head" &&
    !branchChanged &&
    incoming.branches === undefined &&
    prev?.branches !== undefined
      ? { branches: prev.branches }
      : {}),
  };
  state.gitStatusByCwd[key] = merged;

  const displayBranch = formatDisplayBranch(merged);
  const host = state.hosts.find((h) => h.id === hostId);
  let matchedWsEntry: WorkspaceEntry | undefined;
  if (host?.workspaceEntries) {
    const nextEntries = host.workspaceEntries.map((entry) => {
      if (!sameWorkspacePath(entry.cwd, effectiveCwd)) return entry;
      const entryMainRepoRoot = merged.isWorktree
        ? (resolvedMainRepoRoot ??
          (entry.mainRepoRoot && !sameWorkspacePath(entry.mainRepoRoot, entry.cwd)
            ? entry.mainRepoRoot
            : undefined))
        : (resolvedMainRepoRoot ?? entry.mainRepoRoot);
      const isManagedWorktree = merged.isWorktree
        ? entry.isManagedWorktree ||
          isLikelyManagedWorktreePath(entry.cwd) ||
          undefined
        : entry.isManagedWorktree;
      const updated: WorkspaceEntry = {
        ...entry,
        ...(host.status === "online" ? { pathExists: merged.pathExists } : {}),
        isGitRepo: merged.isGitRepo,
        isWorktree: merged.isWorktree,
        ...(entryMainRepoRoot ? { mainRepoRoot: entryMainRepoRoot } : {}),
        ...(isManagedWorktree !== undefined ? { isManagedWorktree } : {}),
        branch: displayBranch,
      };
      matchedWsEntry = updated;
      return updated;
    });
    (host as MutableHostWorkspaceField).workspaceEntries = nextEntries;
  }

  const syncSessionGitIdentity = (
    target: SessionItem,
    mutable: MutableSessionGitFields,
  ): void => {
    mutable.isWorktree = merged.isWorktree;
    if (merged.isWorktree) {
      const prevMainRoot =
        target.mainRepoRoot ??
        (target.repoRoot && !sameWorkspacePath(target.repoRoot, target.cwd)
          ? target.repoRoot
          : undefined);
      const sessionMainRoot =
        resolvedMainRepoRoot ??
        matchedWsEntry?.mainRepoRoot ??
        prevMainRoot;
      if (sessionMainRoot) {
        mutable.repoRoot = sessionMainRoot;
        mutable.mainRepoRoot = sessionMainRoot;
        const mainWs = findMainWorkspaceEntry(host, sessionMainRoot);
        const mainProject = mainWs?.project || pathBaseName(sessionMainRoot);
        if (mainProject) target.project = mainProject;
      }
      if (
        target.isManagedWorktree ||
        matchedWsEntry?.isManagedWorktree ||
        isLikelyManagedWorktreePath(target.cwd)
      ) {
        mutable.isManagedWorktree = true;
      }
    } else {
      const root = resolvedMainRepoRoot ?? merged.repoRoot;
      if (root !== undefined) mutable.repoRoot = root;
      if (resolvedMainRepoRoot !== undefined) {
        mutable.mainRepoRoot = resolvedMainRepoRoot;
      }
    }
  };

  if (
    state.draftSession &&
    state.draftSession.hostId === hostId &&
    sameWorkspacePath(state.draftSession.cwd, effectiveCwd)
  ) {
    state.draftSession.branch = displayBranch;
    state.draftSession.telemetry.branch = displayBranch;
    const mutableDraft = state.draftSession as MutableSessionGitFields;
    syncSessionGitIdentity(state.draftSession, mutableDraft);
  }

  for (const s of state.sessions) {
    if (s.hostId !== hostId || !sameWorkspacePath(s.cwd, effectiveCwd)) continue;
    const prevBranch = s.branch;
    const mutable = s as MutableSessionGitFields;
    s.branch = displayBranch;
    s.telemetry.branch = displayBranch;
    syncSessionGitIdentity(s, mutable);

    if (s.isDraft || s.archived || merged.isWorktree || s.isWorktree) {
      continue;
    }

    if (opts?.intentionalCheckout) {
      const shouldResetBaseline =
        (opts.checkoutSessionId && s.id === opts.checkoutSessionId) ||
        s.status === "idle";
      if (shouldResetBaseline) {
        if (displayBranch) mutable.baselineBranch = displayBranch;
        mutable.branchDrift = null;
        continue;
      }
    }

    if (!displayBranch) continue;
    const baseline = s.baselineBranch ?? (prevBranch || undefined);
    if (!baseline) {
      mutable.baselineBranch = displayBranch;
      mutable.branchDrift = null;
    } else if (displayBranch === baseline) {
      mutable.baselineBranch = baseline;
      mutable.branchDrift = null;
    } else {
      mutable.baselineBranch = baseline;
      const duringRun = isSessionBusyStatus(s.status);
      const prevDrift = s.branchDrift;
      const sameDrift =
        prevDrift &&
        prevDrift.from === baseline &&
        prevDrift.to === displayBranch;
      mutable.branchDrift = {
        from: baseline,
        to: displayBranch,
        duringRun: sameDrift ? prevDrift.duringRun || duringRun : duringRun,
        detectedAt: sameDrift ? prevDrift.detectedAt : now,
      };
    }
  }

  return merged;
}

export interface ElectronActionDeps {
  readonly api: ElectronDesktopApi;
  readonly state: DesktopSnapshot;
  readonly emit: () => void;
  readonly recordError: (
    res: ElectronIpcResult | undefined,
    fallback: string,
    scopeOpts?: {
      readonly scope?: ScopedErrorScope;
      readonly hostId?: string;
      readonly sessionId?: string;
      readonly transient?: boolean;
      readonly id?: string;
    },
  ) => void;
  readonly applyCoordinator: (
    coord: CoordinatorSnapshot,
    hydrateNew?: boolean,
  ) => void;
  readonly hydrateAndSync: (
    nodeId: string,
    opts?: { readonly awaitTier2?: boolean },
  ) => Promise<void>;
  readonly refreshLiveState: () => Promise<void>;
  readonly followActive?: (nodeId: string, sessionId: string) => Promise<void>;
  readonly acpPoller?: AcpSessionPoller;
  readonly runtimeRegistry?: SessionRuntimeRegistry;
  readonly archiveSession?: (
    sessionId: string,
    opts?: { force?: boolean },
  ) => Promise<ArchiveSessionResult>;
  readonly createSession?: (
    nodeId: string,
    workspaceId?: string,
    initialDraftGit?: DraftGitConfig,
    opts?: CreateSessionOptions,
  ) => Promise<SessionItem | null>;
  readonly onRefreshCommands?: (session: SessionItem) => void;
  readonly onActiveSessionTransition?: (
    result: ReconcileActiveSessionResult,
  ) => void;
  readonly onHostRemoved?: (hostId: string) => void;
  readonly now?: () => number;
}

export type ElectronExtraActions = Pick<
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
  | "listExternalEngines"
  | "connectExternalEngine"
  | "disconnectExternalEngine"
  | "saveCustomExternalEngine"
  | "deleteCustomExternalEngine"
  | "getEngineAuthStatus"
  | "authenticateEngine"
  | "logoutEngine"
  | "pollAuthTerminal"
  | "writeAuthTerminal"
  | "cancelAuthTerminal"
  | "refreshExternalQuota"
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

export function createElectronExtraActions(
  deps: ElectronActionDeps,
): ElectronExtraActions {
  const {
    api,
    state,
    emit,
    recordError,
    applyCoordinator,
    hydrateAndSync,
    refreshLiveState,
    followActive,
    acpPoller,
    archiveSession,
    createSession,
    onActiveSessionTransition,
    now,
  } = deps;
  const providerActions = createElectronProviderActions({
    api,
    state,
    emit,
    recordError,
  });
  const runtimeRegistry =
    deps.runtimeRegistry ??
    createDefaultSessionRuntimeRegistry({ api, acpPoller });
  const inFlightDiscoverWorktrees = new Map<
    string,
    Promise<WorkspaceGitWorktreesResult | null>
  >();
  const inFlightPathChecks = new Map<string, Promise<void>>();
  const inFlightGitByKey = new Map<string, Promise<WorkspaceGitStatus | null>>();

  const switchDraftToNextWorkspace = async (
    hostId: string,
    host: HostNode | undefined,
    excludeNormalizedCwd?: string,
  ): Promise<void> => {
    const prevDraft = state.draftSession;
    if (!prevDraft) return;
    const nextEntry = host?.workspaceEntries?.find(
      (e) =>
        !excludeNormalizedCwd ||
        workspacePathKey(e.cwd) !== workspacePathKey(excludeNormalizedCwd),
    );
    const nextProject =
      nextEntry?.project ??
      (host?.workspaceEntries === undefined ? host?.projects[0] : undefined);
    if (nextEntry || nextProject) {
      if (createSession) {
        await createSession(hostId, nextEntry?.id ?? nextProject!);
        return;
      }
      const nextWsId = nextEntry?.id;
      const nextCwd = nextEntry?.cwd ?? "";
      const nextProj = nextEntry?.project ?? nextProject!;
      const nextDraftId = `draft:${hostId}:${nextWsId || nextProj || "default"}`;
      const cachedGit = nextCwd
        ? state.gitStatusByCwd[workspaceGitKey(hostId, nextCwd)]
        : undefined;
      const nextBranch =
        (cachedGit ? formatDisplayBranch(cachedGit) : undefined) ??
        nextEntry?.branch ??
        "";
      const {
        isWorktree: _dropIsWorktree,
        repoRoot: _dropRepoRoot,
        pendingWorkId: _dropPendingWorkId,
        ...draftRest
      } = prevDraft;
      const nextIsWorktree = cachedGit?.isWorktree ?? nextEntry?.isWorktree;
      delete state.messagesBySession[prevDraft.id];
      state.draftSession = {
        ...draftRest,
        id: nextDraftId,
        project: nextProj,
        workspaceId: nextWsId,
        cwd: nextCwd,
        branch: nextBranch,
        ...(nextIsWorktree !== undefined ? { isWorktree: nextIsWorktree } : {}),
        ...(cachedGit?.repoRoot ? { repoRoot: cachedGit.repoRoot } : {}),
        draftGit: { mode: "local" },
        telemetry: {
          ...prevDraft.telemetry,
          branch: nextBranch,
        },
      };
      state.activeWorkspace = {
        hostId,
        project: nextProj,
        cwd: nextCwd,
      };
      state.messagesBySession[nextDraftId] = [];
      emit();
      return;
    }
    delete state.messagesBySession[prevDraft.id];
    state.draftSession = null;
    state.activeWorkspace = null;
    emit();
  };

  const extraActions: ElectronExtraActions = {
    ...providerActions,
    async createWorkspace(nodeId, explicitPath) {
      let targetPath = explicitPath?.trim();
      if (!targetPath) {
        const picked = await safeInvoke(() =>
          api.workspaces?.pickDir({ nodeId }),
        );
        if (!picked?.ok) {
          recordError(picked, "选择工作区目录失败");
          return { ok: false };
        }
        const rec = isRec(picked.data) ? picked.data : null;
        targetPath =
          typeof picked.data === "string"
            ? picked.data.trim()
            : typeof rec?.path === "string"
              ? rec.path.trim()
              : undefined;
        if (!targetPath) return { ok: false };
      }

      let consolidatedFromWorktree = false;
      const hostBeforeProbe = state.hosts.find((h) => h.id === nodeId);
      if (
        hostBeforeProbe?.status === "online" &&
        api.workspaces?.gitStatus
      ) {
        const probeRes = await safeInvoke(() =>
          api.workspaces?.gitStatus?.({
            nodeId,
            cwd: targetPath,
            mode: "head",
          }),
        );
        const probed = probeRes?.ok ? probeRes.data : undefined;
        if (probed?.isGitRepo && probed.isWorktree) {
          const mainRoot =
            probed.mainRepoRoot?.trim() ||
            resolveMainRepoRootFromGit(probed);
          if (mainRoot && !sameWorkspacePath(mainRoot, targetPath)) {
            targetPath = mainRoot;
            consolidatedFromWorktree = true;
          }
        }
      }

      if (consolidatedFromWorktree) {
        const hostBeforeCreate = state.hosts.find((h) => h.id === nodeId);
        const existingMainEntry =
          hostBeforeCreate?.workspaceEntries?.find(
            (e) =>
              Boolean(e.cwd) &&
              sameWorkspacePath(e.cwd, targetPath) &&
              e.isWorktree !== true &&
              e.isManagedWorktree !== true,
          ) ??
          hostBeforeCreate?.workspaceEntries?.find(
            (e) => Boolean(e.cwd) && sameWorkspacePath(e.cwd, targetPath),
          );
        if (existingMainEntry) {
          void extraActions.listWorkspaceWorktrees(
            nodeId,
            existingMainEntry.cwd,
            { includeStatus: false },
          );
          return {
            ok: true,
            project: existingMainEntry.project || pathBase(existingMainEntry.cwd),
            workspaceId: existingMainEntry.id,
            cwd: existingMainEntry.cwd,
            created: false,
          };
        }
      }

      const prevProjects = new Set(
        state.hosts.find((h) => h.id === nodeId)?.projects ?? [],
      );
      const res = await safeInvoke(() =>
        api.workspaces?.create({ nodeId, path: targetPath }),
      );
      if (!res?.ok) {
        recordError(res, "创建工作区失败");
        return { ok: false };
      }
      const resData = isRec(res.data) ? res.data : null;
      const wsObj =
        resData && isRec(resData.workspace) ? resData.workspace : resData;
      const workspaceId = str(wsObj?.workspaceId) ?? str(wsObj?.id);
      const cwd = str(wsObj?.path) ?? str(wsObj?.cwd) ?? targetPath;
      const rawTitle = str(wsObj?.title) ?? str(wsObj?.name);
      const created =
        typeof resData?.created === "boolean"
          ? resData.created
          : typeof wsObj?.created === "boolean"
            ? wsObj.created
            : undefined;

      await hydrateAndSync(nodeId);

      if (consolidatedFromWorktree) {
        void extraActions.listWorkspaceWorktrees(nodeId, cwd || targetPath, {
          includeStatus: false,
        });
      }

      const host = state.hosts.find((h) => h.id === nodeId);
      const hostProjects = host?.projects ?? [];
      const baseName = cwd ? pathBase(cwd) : undefined;
      const matchedSession = state.sessions.find(
        (s) =>
          s.hostId === nodeId &&
          ((workspaceId !== undefined && s.workspaceId === workspaceId) ||
            (cwd !== undefined && s.cwd === cwd)),
      );
      const addedProject = hostProjects.find((p) => !prevProjects.has(p));
      const project =
        (rawTitle &&
        (hostProjects.length === 0 || hostProjects.includes(rawTitle))
          ? rawTitle
          : undefined) ??
        (baseName && hostProjects.includes(baseName) ? baseName : undefined) ??
        matchedSession?.project ??
        addedProject ??
        rawTitle ??
        baseName ??
        workspaceId;

      return {
        ok: true,
        ...(project ? { project } : {}),
        ...(workspaceId ? { workspaceId } : {}),
        ...(cwd ? { cwd } : {}),
        ...(created !== undefined ? { created } : {}),
      };
    },
    async deleteWorkspace(hostId, workspaceId, opts) {
      const host = state.hosts.find((h) => h.id === hostId);
      const trimmedRef = workspaceId.trim();
      const entry =
        host?.workspaceEntries?.find((e) => e.id === trimmedRef) ??
        host?.workspaceEntries?.find(
          (e) =>
            e.isManagedWorktree !== true &&
            (sameWorkspacePath(e.cwd, trimmedRef) || e.project === trimmedRef),
        ) ??
        host?.workspaceEntries?.find(
          (e) =>
            sameWorkspacePath(e.cwd, trimmedRef) || e.project === trimmedRef,
        );
      const targetWorkspaceId = entry?.id ?? trimmedRef;
      const targetCwd = entry?.cwd;
      const targetProject = entry?.project;
      const isMainWorkspaceTarget =
        entry?.isManagedWorktree !== true && entry?.isWorktree !== true;

      const matchesWorkspace = (s: SessionItem): boolean => {
        if (s.hostId !== hostId) return false;
        if (s.workspaceId && s.workspaceId === targetWorkspaceId) return true;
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
        if (
          !s.workspaceId &&
          !s.isWorktree &&
          targetProject &&
          s.project === targetProject
        ) {
          return true;
        }
        return false;
      };

      const activeWsSessions = state.sessions.filter(
        (s) => !s.archived && matchesWorkspace(s),
      );
      if (activeWsSessions.some((s) => isSubtreeBusy(state.sessions, s.id))) {
        return {
          ok: false,
          error: "该工作区仍有正在运行或待处理的会话，请先停止后再移除",
        };
      }

      const prevSessions = [...state.sessions];
      const archivedSessionIds: string[] = [];
      const archivedIdSet = new Set<string>();
      const pushArchivedId = (id: string): void => {
        if (!archivedIdSet.has(id)) {
          archivedIdSet.add(id);
          archivedSessionIds.push(id);
        }
      };
      let archivedExternalSessionIds: string[] = [];
      if (opts?.archiveActiveSessions) {
        const activeWsIdSet = new Set(activeWsSessions.map((s) => s.id));
        const idleExternalSessions = activeWsSessions.filter((s) => {
          if (s.isDraft || isDraftSessionId(s.id) || s.status !== "idle") {
            return false;
          }
          return runtimeRegistry.adapterForSession(s.id, s).id !== "dsh";
        });
        if (idleExternalSessions.length > 0) {
          archivedExternalSessionIds = await archiveExternalSessionsForCleanup({
            state,
            hostId,
            sessions: idleExternalSessions,
            runtimeRegistry,
            onActiveSessionTransition,
            reconcile: false,
            now,
          });
          for (const sid of archivedExternalSessionIds) pushArchivedId(sid);
        }
        for (const s of activeWsSessions) {
          if (
            s.isDraft ||
            isDraftSessionId(s.id) ||
            s.archived ||
            s.status !== "idle"
          ) {
            continue;
          }
          const adapter = runtimeRegistry.adapterForSession(s.id, s);
          if (adapter.id !== "dsh") continue;
          if (
            s.origin === "subagent" &&
            s.parentSessionId &&
            activeWsIdSet.has(s.parentSessionId)
          ) {
            continue;
          }
          const descendantIds = collectSubagentDescendantIds(
            state.sessions,
            s.id,
          );
          if (archiveSession) {
            const ar = await archiveSession(s.id);
            if (ar.ok) {
              pushArchivedId(s.id);
              for (const descId of descendantIds) {
                const desc = state.sessions.find((item) => item.id === descId);
                if (desc?.archived) pushArchivedId(descId);
              }
            }
          } else {
            const { result: ar, archivedDescendantIds } =
              await adapter.archiveTree(hostId, s.id, descendantIds);
            if (ar?.ok) {
              const effectiveArchivedAt = now ? now() : Date.now();
              const treeIds = new Set<string>([
                s.id,
                ...archivedDescendantIds,
              ]);
              for (const item of state.sessions) {
                if (!treeIds.has(item.id)) continue;
                const mutable = item as MutableSessionArchiveFields;
                mutable.archived = true;
                mutable.status = "archived";
                mutable.archivedAtMs = effectiveArchivedAt;
                if (item.telemetry) {
                  (item.telemetry as { backgroundJobs: number }).backgroundJobs = 0;
                }
              }
              for (const id of treeIds) {
                delete state.pendingApprovalsBySession[id];
                delete state.pendingQuestionsBySession[id];
                if (state.queuedMessagesBySession) {
                  delete state.queuedMessagesBySession[id];
                }
                pushArchivedId(id);
              }
            }
          }
        }
        if (archivedSessionIds.length > 0) {
          const transition = reconcileActiveSession(state, {
            affectedSessionIds: archivedIdSet,
            prevSessions,
          });
          if (transition.changed) {
            if (transition.nextActiveSession) {
              clearSessionUnreadOnSelect(
                state.sessions,
                transition.nextActiveSession,
              );
            }
            onActiveSessionTransition?.(transition);
          }
        }
      }

      if (!api.workspaces?.delete) {
        const msg = "当前宿主暂不支持移除工作区";
        recordScopedErrorOnState(state, {
          scope: "action",
          hostId,
          message: msg,
        });
        emit();
        return {
          ok: false,
          error: msg,
          ...(archivedSessionIds.length > 0 ? { archivedSessionIds } : {}),
        };
      }

      const res = await safeInvoke(() =>
        api.workspaces?.delete?.({
          nodeId: hostId,
          workspaceId: targetWorkspaceId,
        }),
      );
      if (!res?.ok) {
        recordError(res, "移除工作区失败");
        return {
          ok: false,
          error: res?.error ? formatUserError(res.error) : "移除工作区失败",
          ...(archivedSessionIds.length > 0 ? { archivedSessionIds } : {}),
        };
      }

      if (targetCwd) {
        const cache = state.worktreesByRepo as Record<
          string,
          WorkspaceGitWorktreesResult
        >;
        delete cache[workspaceGitKey(hostId, targetCwd)];
        pruneWorktreeFromCache(state, hostId, [targetCwd]);
      }

      const draftWasInDeleted = Boolean(
        state.draftSession && matchesWorkspace(state.draftSession),
      );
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
      await hydrateAndSync(hostId);

      if (
        draftWasInDeleted &&
        state.draftSession &&
        matchesWorkspace(state.draftSession)
      ) {
        const updatedHost = state.hosts.find((h) => h.id === hostId);
        await switchDraftToNextWorkspace(hostId, updatedHost);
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
        emit();
      }

      return { ok: true, archivedSessionIds };
    },
    async checkWorkspacePaths(hostId) {
      const existingCheck = inFlightPathChecks.get(hostId);
      if (existingCheck) return existingCheck;
      const run = (async (): Promise<void> => {
        const host = state.hosts.find((h) => h.id === hostId);
        if (!host || host.status !== "online") return;
        if (!api.workspaces?.checkPaths) return;
        const entries = host.workspaceEntries ?? [];
        const paths = Array.from(
          new Set(
            entries.map((e) => e.cwd).filter((p): p is string => Boolean(p)),
          ),
        );
        if (paths.length === 0) return;

        const res = await safeInvoke(() =>
          api.workspaces?.checkPaths?.({ nodeId: hostId, paths }),
        );
        if (!res?.ok || !res.data?.results) return;
        const latestHost = state.hosts.find((h) => h.id === hostId);
        if (
          !latestHost ||
          latestHost.status !== "online" ||
          !latestHost.workspaceEntries
        ) {
          return;
        }
        const results = res.data.results;
        const nextEntries = latestHost.workspaceEntries.map((entry) => {
          const info = entry.cwd ? results[entry.cwd] : undefined;
          if (!info) return entry;
          return {
            ...entry,
            pathExists: info.exists && info.isDirectory,
            isGitRepo: info.isGitRepo,
            isWorktree: info.isWorktree,
            ...(info.isGitRepo ? { branch: info.branch } : { branch: "" }),
          };
        });
        (latestHost as MutableHostWorkspaceField).workspaceEntries = nextEntries;
        emit();
      })();
      inFlightPathChecks.set(hostId, run);
      try {
        await run;
      } finally {
        if (inFlightPathChecks.get(hostId) === run) {
          inFlightPathChecks.delete(hostId);
        }
      }
    },
    async refreshWorkspaceGit(hostId, cwd, opts) {
      const trimmedCwd = cwd.trim();
      if (!hostId || !trimmedCwd) return null;
      const host = state.hosts.find((h) => h.id === hostId);
      if (host && host.status !== "online") return null;
      if (!api.workspaces?.gitStatus) return null;

      const mode = opts?.mode ?? "head";
      const sid =
        opts?.sessionId && !isDraftSessionId(opts.sessionId)
          ? opts.sessionId
          : undefined;
      const dedupKey = `${workspaceGitKey(hostId, trimmedCwd)}::${mode}::${opts?.includeBranches ? "b" : ""}`;
      if (mode === "head") {
        const existingFlight = inFlightGitByKey.get(dedupKey);
        if (existingFlight) {
          const shared = await existingFlight;
          return shared ? structuredClone(shared) : null;
        }
      }

      const task = (async (): Promise<WorkspaceGitStatus | null> => {
        const res = await safeInvoke(() =>
          api.workspaces?.gitStatus?.({
            nodeId: hostId,
            cwd: trimmedCwd,
            mode,
            ...(opts?.includeBranches !== undefined
              ? { includeBranches: opts.includeBranches }
              : {}),
            ...(sid ? { sessionId: sid } : {}),
          }),
        );
        if (!res?.ok || !res.data) return null;
        const merged = applyWorkspaceGitStatus(
          state,
          hostId,
          trimmedCwd,
          res.data,
          {
            mode,
            now,
          },
        );
        emit();
        return structuredClone(merged);
      })();

      if (mode === "head") {
        inFlightGitByKey.set(dedupKey, task);
      }
      try {
        return await task;
      } finally {
        if (inFlightGitByKey.get(dedupKey) === task) {
          inFlightGitByKey.delete(dedupKey);
        }
      }
    },
    async checkoutWorkspaceBranch(hostId, cwd, req) {
      const trimmedCwd = cwd.trim();
      const targetBranch = req.branch.trim();
      if (!hostId || !trimmedCwd || !targetBranch) {
        return { ok: false, error: "分支名称不能为空" };
      }

      const busyInCwd = state.sessions.some(
        (s) =>
          !s.archived &&
          s.hostId === hostId &&
          s.cwd === trimmedCwd &&
          isSessionBusyStatus(s.status),
      );
      if (busyInCwd) {
        return {
          ok: false,
          error: "当前工作区有正在运行的会话，请等待空闲后再切换分支",
          code: "SESSION_BUSY",
        };
      }

      if (!api.workspaces?.gitCheckout) {
        return {
          ok: false,
          error: "当前宿主暂不支持切换分支",
          code: "UNSUPPORTED_METHOD",
        };
      }

      const res = await safeInvoke(() =>
        api.workspaces?.gitCheckout?.({
          nodeId: hostId,
          cwd: trimmedCwd,
          branch: targetBranch,
          ...(req.create !== undefined ? { create: req.create } : {}),
          ...(req.baseRef ? { baseRef: req.baseRef } : {}),
        }),
      );
      if (!res?.ok) {
        recordError(res, "切换分支失败");
        return {
          ok: false,
          error: res?.error ? formatUserError(res.error) : "切换分支失败",
          ...(res?.code ? { code: res.code } : {}),
        };
      }

      if (res.data) {
        applyWorkspaceGitStatus(state, hostId, trimmedCwd, res.data, {
          mode: "full",
          intentionalCheckout: true,
          checkoutSessionId: req.sessionId,
          now,
        });
        emit();
      } else {
        for (const s of state.sessions) {
          if (s.hostId !== hostId || s.cwd !== trimmedCwd || s.archived)
            continue;
          s.branch = targetBranch;
          s.telemetry.branch = targetBranch;
          const mutable = s as MutableSessionGitFields;
          if (
            !s.isWorktree &&
            (s.id === req.sessionId || s.status === "idle")
          ) {
            mutable.baselineBranch = targetBranch;
            mutable.branchDrift = null;
          }
        }
        if (
          state.draftSession &&
          state.draftSession.hostId === hostId &&
          state.draftSession.cwd === trimmedCwd
        ) {
          state.draftSession.branch = targetBranch;
          state.draftSession.telemetry.branch = targetBranch;
        }
        emit();
      }
      return { ok: true };
    },
    async listWorkspaceWorktrees(hostId, cwd, opts) {
      const trimmedCwd = cwd.trim();
      if (!hostId || !trimmedCwd) return null;
      const host = state.hosts.find((h) => h.id === hostId);
      if (host && host.status !== "online") return null;
      if (!api.workspaces?.gitWorktrees) return null;

      const res = await safeInvoke(() =>
        api.workspaces?.gitWorktrees?.({
          nodeId: hostId,
          cwd: trimmedCwd,
          ...(opts?.includeStatus !== undefined
            ? { includeStatus: opts.includeStatus }
            : {}),
          ...(opts?.refresh !== undefined ? { refresh: opts.refresh } : {}),
        }),
      );
      if (!res?.ok || !res.data) return null;
      const prevBucket = res.data.repoRoot?.trim()
        ? state.worktreesByRepo[
            workspaceGitKey(hostId, res.data.repoRoot.trim())
          ]
        : undefined;
      const prevWorktrees = prevBucket?.worktrees ?? [];
      const worktrees = Array.isArray(res.data.worktrees)
        ? res.data.worktrees.map((w) => {
            const copy = { ...w };
            if (opts?.includeStatus === false && copy.dirtyCount === undefined) {
              const prevEntry = prevWorktrees.find((p) =>
                sameWorkspacePath(p.path, copy.path),
              );
              if (typeof prevEntry?.dirtyCount === "number") {
                return { ...copy, dirtyCount: prevEntry.dirtyCount };
              }
            }
            return copy;
          })
        : [];
      const result: WorkspaceGitWorktreesResult = {
        repoRoot: res.data.repoRoot,
        managedRoot: res.data.managedRoot,
        worktrees,
        refreshedAt: res.data.refreshedAt || (now ? now() : Date.now()),
      };

      let stateChanged = setWorktreesCacheEntry(state, hostId, result);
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
            stateChanged = true;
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
            (latestHost as MutableHostWorkspaceField).workspaceEntries =
              nextEntries;
          }
        }
        const mainWs = findMainWorkspaceEntry(latestHost, result.repoRoot);
        const mainProject =
          mainWs?.project || pathBaseName(result.repoRoot);
        for (const s of state.sessions) {
          if (s.hostId !== hostId || !s.cwd) continue;
          const matchedWt = linkedWorktrees.find((w) =>
            sameWorkspacePath(s.cwd, w.path),
          );
          if (!matchedWt) continue;
          const mutable = s as MutableSessionGitFields;
          const nextManaged =
            typeof matchedWt.isManaged === "boolean"
              ? matchedWt.isManaged
              : isLikelyManagedWorktreePath(s.cwd, result.managedRoot);
          if (
            s.isWorktree !== true ||
            s.repoRoot !== result.repoRoot ||
            s.mainRepoRoot !== result.repoRoot ||
            s.isManagedWorktree !== nextManaged ||
            (mainProject && s.project !== mainProject)
          ) {
            mutable.isWorktree = true;
            mutable.repoRoot = result.repoRoot;
            mutable.mainRepoRoot = result.repoRoot;
            mutable.isManagedWorktree = nextManaged;
            if (mainProject) s.project = mainProject;
            stateChanged = true;
          }
        }
      }
      if (stateChanged) emit();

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

      if (!api.workspaces?.gitWorktreeCreate) {
        return {
          ok: false,
          code: "UNSUPPORTED_METHOD",
          error: "当前宿主暂不支持创建 Git Worktree",
        };
      }

      const res = await safeInvoke(() =>
        api.workspaces?.gitWorktreeCreate?.({
          nodeId: hostId,
          cwd: trimmedCwd,
          ...(rawBaseRef ? { baseRef: rawBaseRef } : {}),
          ...(rawBranch ? { branchName: rawBranch } : {}),
          ...(rawExisting ? { existingBranch: rawExisting } : {}),
        }),
      );

      const resData = res?.data;
      const dataRec: Rec | undefined = isRec(resData)
        ? (resData as unknown as Rec)
        : undefined;
      const wtPath = res?.ok ? resData?.worktreePath?.trim() : "";
      if (!res?.ok || !resData || resData.ok === false || !wtPath) {
        const errCode = res?.code ?? (dataRec ? str(dataRec.code) : undefined);
        const rawErr = res?.error ?? (dataRec ? str(dataRec.error) : undefined);
        return {
          ok: false,
          ...(errCode ? { code: errCode } : {}),
          error: formatWorktreeCreateError(errCode, rawErr),
        };
      }

      const wtBranch = resData.branch?.trim() || rawExisting || rawBranch || "";
      const wtRepoRoot =
        resData.git?.mainRepoRoot?.trim() ||
        resData.repoRoot?.trim() ||
        trimmedCwd;
      const wtBaseRef =
        resData.baseRef?.trim() ||
        rawBaseRef ||
        (rawExisting ? wtBranch : undefined);
      const ts = now ? now() : Date.now();

      if (resData.git) {
        state.gitStatusByCwd[workspaceGitKey(hostId, wtPath)] = {
          ...resData.git,
          cwd: wtPath,
          isWorktree: true,
          mainRepoRoot: resData.git.mainRepoRoot?.trim() || wtRepoRoot,
          refreshedAt: resData.git.refreshedAt || ts,
        };
      }
      upsertWorktreeCacheEntry(state, hostId, {
        repoRoot: wtRepoRoot,
        entry: {
          path: wtPath,
          branch: wtBranch,
          ...(resData.git?.headSha ? { headSha: resData.git.headSha } : {}),
          detached: resData.git?.detached ?? false,
          isMain: false,
          isManaged: true,
          pathExists: resData.git?.pathExists ?? true,
          dirtyCount: resData.git?.dirtyCount ?? 0,
          prunable: false,
        },
        now: ts,
      });
      emit();

      void extraActions.listWorkspaceWorktrees(hostId, wtRepoRoot, {
        includeStatus: true,
        refresh: true,
      });
      void extraActions.refreshWorkspaceGit(hostId, wtRepoRoot, {
        mode: "full",
        includeBranches: true,
      });

      return {
        ok: true,
        worktreePath: wtPath,
        branch: wtBranch,
        ...(wtBaseRef ? { baseRef: wtBaseRef } : {}),
        repoRoot: wtRepoRoot,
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
            const norm = workspacePathKey(cwd);
            if (!norm || seenCwds.has(norm)) continue;
            seenCwds.add(norm);
            candidateCwds.push(cwd);
          }

          await runWithBoundedConcurrency(candidateCwds, 4, async (cwd) => {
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

      const normalizedTarget = workspacePathKey(trimmedPath);
      const matchesTarget = (s: SessionItem): boolean =>
        s.hostId === hostId &&
        Boolean(s.cwd) &&
        workspacePathKey(s.cwd) === normalizedTarget;

      const activeWtSessions = state.sessions.filter(
        (s) => !s.archived && matchesTarget(s),
      );
      if (activeWtSessions.some((s) => isSubtreeBusy(state.sessions, s.id))) {
        return {
          ok: false,
          code: "SESSION_ACTIVE",
          error: "该 Worktree 下仍有运行中或待处理的会话，请先停止后再清理",
        };
      }

      if (!api.workspaces?.gitWorktreeRemove) {
        return {
          ok: false,
          code: "UNSUPPORTED_METHOD",
          error: "当前宿主暂不支持移除 Git Worktree",
        };
      }

      const shouldCleanSessions = opts?.archiveSessions !== false;
      const findIdleExternalSessions = (
        extraNormalizedPath?: string,
      ): SessionItem[] =>
        state.sessions.filter(
          (s) =>
            !s.archived &&
            s.hostId === hostId &&
            Boolean(s.cwd) &&
            (workspacePathKey(s.cwd) === normalizedTarget ||
              (Boolean(extraNormalizedPath) &&
                workspacePathKey(s.cwd) === workspacePathKey(extraNormalizedPath))) &&
            !s.isDraft &&
            !isDraftSessionId(s.id) &&
            runtimeRegistry.adapterForSession(s.id, s).id !== "dsh" &&
            s.status === "idle",
        );

      const resolveCachedDirtyCount = (): number | undefined => {
        const directGit =
          state.gitStatusByCwd[workspaceGitKey(hostId, trimmedPath)];
        if (typeof directGit?.dirtyCount === "number") {
          return directGit.dirtyCount;
        }
        const hostPrefix = `${hostId}::`;
        for (const [key, bucket] of Object.entries(state.worktreesByRepo)) {
          if (!key.startsWith(hostPrefix)) continue;
          const hit = bucket.worktrees.find(
            (w) => workspacePathKey(w.path) === normalizedTarget,
          );
          if (typeof hit?.dirtyCount === "number") {
            return hit.dirtyCount;
          }
        }
        return undefined;
      };

      const cachedDirtyCount = resolveCachedDirtyCount();
      const preArchivedAcpIds: string[] = [];
      if (
        shouldCleanSessions &&
        (opts?.force === true || cachedDirtyCount === 0)
      ) {
        const preExternalSessions = findIdleExternalSessions();
        if (preExternalSessions.length > 0) {
          const archived = await archiveExternalSessionsForCleanup({
            state,
            hostId,
            sessions: preExternalSessions,
            runtimeRegistry,
            onActiveSessionTransition,
            now,
          });
          preArchivedAcpIds.push(...archived);
        }
      }

      const trimmedCwd = opts?.cwd?.trim();
      const invokeRemove = () =>
        safeInvoke(() =>
          api.workspaces?.gitWorktreeRemove?.({
            nodeId: hostId,
            ...(trimmedCwd ? { cwd: trimmedCwd } : {}),
            worktreePath: trimmedPath,
            ...(opts?.force !== undefined ? { force: opts.force } : {}),
            ...(opts?.deleteBranch !== undefined
              ? { deleteBranch: opts.deleteBranch }
              : {}),
            allowExternal: Boolean(opts?.allowExternal),
          }),
        );

      let res = await invokeRemove();
      const extractErrorCode = (
        r: typeof res,
      ): string | undefined => {
        const data = r?.data;
        const dRec: Rec | undefined = isRec(data)
          ? (data as unknown as Rec)
          : undefined;
        return r?.code ?? (dRec ? str(dRec.code) : undefined);
      };

      if (
        (!res?.ok || (res.data && res.data.ok === false)) &&
        shouldCleanSessions &&
        extractErrorCode(res) === "WORKTREE_REMOVE_FAILED"
      ) {
        const remainingExternal = findIdleExternalSessions();
        if (remainingExternal.length > 0) {
          const archived = await archiveExternalSessionsForCleanup({
            state,
            hostId,
            sessions: remainingExternal,
            runtimeRegistry,
            onActiveSessionTransition,
            now,
          });
          preArchivedAcpIds.push(...archived);
          await waitMs(150);
          res = await invokeRemove();
        } else if (preArchivedAcpIds.length > 0) {
          await waitMs(150);
          res = await invokeRemove();
        }
      }

      const resData = res?.data;
      const dataRec: Rec | undefined = isRec(resData)
        ? (resData as unknown as Rec)
        : undefined;
      const resRec: Rec | undefined = isRec(res)
        ? (res as unknown as Rec)
        : undefined;
      const dirtyCount =
        typeof resData?.dirtyCount === "number"
          ? resData.dirtyCount
          : typeof resRec?.dirtyCount === "number"
            ? resRec.dirtyCount
            : undefined;

      if (!res?.ok || (resData && resData.ok === false)) {
        if (preArchivedAcpIds.length > 0) {
          emit();
        }
        const errCode = res?.code ?? (dataRec ? str(dataRec.code) : undefined);
        const rawErr = res?.error ?? (dataRec ? str(dataRec.error) : undefined);
        return {
          ok: false,
          ...(errCode ? { code: errCode } : {}),
          error: rawErr ? formatUserError(rawErr) : "移除 Git Worktree 失败",
          ...(dirtyCount !== undefined ? { dirtyCount } : {}),
        };
      }

      const removedPath = resData?.removedPath?.trim() || trimmedPath;
      const normalizedRemoved = workspacePathKey(removedPath);

      delete state.gitStatusByCwd[workspaceGitKey(hostId, worktreePath)];
      delete state.gitStatusByCwd[workspaceGitKey(hostId, trimmedPath)];
      delete state.gitStatusByCwd[workspaceGitKey(hostId, removedPath)];
      const hostPrefix = `${hostId}::`;
      for (const key of Object.keys(state.gitStatusByCwd)) {
        if (!key.startsWith(hostPrefix)) continue;
        const norm = workspacePathKey(key.slice(hostPrefix.length));
        if (norm === normalizedTarget || norm === normalizedRemoved) {
          delete state.gitStatusByCwd[key];
        }
      }
      pruneWorktreeFromCache(state, hostId, [
        worktreePath,
        trimmedPath,
        removedPath,
      ]);

      const prevSessions = [...state.sessions];
      const archivedSessionIds: string[] = [...preArchivedAcpIds];
      const postAffectedIds: string[] = [];
      const pushPostArchived = (id: string): void => {
        if (!archivedSessionIds.includes(id)) archivedSessionIds.push(id);
        if (!postAffectedIds.includes(id)) postAffectedIds.push(id);
      };
      if (shouldCleanSessions) {
        const remainingExternal = findIdleExternalSessions(normalizedRemoved);
        if (remainingExternal.length > 0) {
          const postArchivedExternal = await archiveExternalSessionsForCleanup({
            state,
            hostId,
            sessions: remainingExternal,
            runtimeRegistry,
            onActiveSessionTransition,
            reconcile: false,
            markCwdMissing: true,
            now,
          });
          for (const sid of postArchivedExternal) {
            pushPostArchived(sid);
          }
        }
        const sessionsToArchive = state.sessions.filter(
          (s) =>
            !s.archived &&
            s.hostId === hostId &&
            Boolean(s.cwd) &&
            (workspacePathKey(s.cwd) === normalizedTarget ||
              workspacePathKey(s.cwd) === normalizedRemoved) &&
            !s.isDraft &&
            !isDraftSessionId(s.id) &&
            runtimeRegistry.adapterForSession(s.id, s).id === "dsh" &&
            s.status === "idle",
        );
        const batchDshIds = new Set(sessionsToArchive.map((s) => s.id));
        for (const s of sessionsToArchive) {
          if (
            s.archived ||
            (s.origin === "subagent" &&
              s.parentSessionId &&
              batchDshIds.has(s.parentSessionId))
          ) {
            continue;
          }
          const descendantIds = collectSubagentDescendantIds(
            state.sessions,
            s.id,
          );
          if (archiveSession) {
            const ar = await archiveSession(s.id);
            if (ar.ok) {
              pushPostArchived(s.id);
              for (const descId of descendantIds) {
                const desc = state.sessions.find((item) => item.id === descId);
                if (desc?.archived) pushPostArchived(descId);
              }
            }
          } else {
            const adapter = runtimeRegistry.adapterForSession(s.id, s);
            const { result: ar, archivedDescendantIds } =
              await adapter.archiveTree(hostId, s.id, descendantIds);
            if (ar?.ok) {
              const effectiveArchivedAt = now ? now() : Date.now();
              const treeIds = new Set<string>([
                s.id,
                ...archivedDescendantIds,
              ]);
              for (const item of state.sessions) {
                if (!treeIds.has(item.id)) continue;
                const mutable = item as MutableSessionArchiveFields;
                mutable.archived = true;
                mutable.status = "archived";
                mutable.archivedAtMs = effectiveArchivedAt;
                mutable.cwdExists = false;
                if (item.telemetry) {
                  (item.telemetry as { backgroundJobs: number }).backgroundJobs = 0;
                }
              }
              for (const id of treeIds) {
                delete state.pendingApprovalsBySession[id];
                delete state.pendingQuestionsBySession[id];
                if (state.queuedMessagesBySession) {
                  delete state.queuedMessagesBySession[id];
                }
                pushPostArchived(id);
              }
            }
          }
        }
        if (postAffectedIds.length > 0) {
          const transition = reconcileActiveSession(state, {
            affectedSessionIds: new Set(postAffectedIds),
            prevSessions,
          });
          if (transition.changed) {
            if (transition.nextActiveSession) {
              clearSessionUnreadOnSelect(
                state.sessions,
                transition.nextActiveSession,
              );
            }
            onActiveSessionTransition?.(transition);
          }
        }
      }

      // Mark cwdExists = false for all sessions (and their descendant subagents) pointing at the removed worktree
      const missingCwdIds = new Set<string>();
      for (const s of state.sessions) {
        if (
          s.hostId === hostId &&
          Boolean(s.cwd) &&
          (workspacePathKey(s.cwd) === normalizedTarget ||
            workspacePathKey(s.cwd) === normalizedRemoved)
        ) {
          missingCwdIds.add(s.id);
          for (const descId of collectSubagentDescendantIds(
            state.sessions,
            s.id,
          )) {
            missingCwdIds.add(descId);
          }
        }
      }
      for (const s of state.sessions) {
        if (missingCwdIds.has(s.id)) {
          (s as MutableSessionArchiveFields).cwdExists = false;
        }
      }

      // Best-effort cleanup of any DSH auto-registered workspace entry pointing at the removed worktree
      const hostForStale = state.hosts.find((h) => h.id === hostId);
      const staleEntries = (hostForStale?.workspaceEntries ?? []).filter(
        (e) =>
          Boolean(e.cwd) &&
          (workspacePathKey(e.cwd) === normalizedTarget ||
            workspacePathKey(e.cwd) === normalizedRemoved),
      );
      if (staleEntries.length > 0) {
        if (api.workspaces?.delete) {
          for (const stale of staleEntries) {
            await safeInvoke(() =>
              api.workspaces?.delete?.({
                nodeId: hostId,
                workspaceId: stale.id,
              }),
            );
          }
        }
        if (hostForStale?.workspaceEntries) {
          const staleIds = new Set(staleEntries.map((e) => e.id));
          const nextEntries = hostForStale.workspaceEntries.filter(
            (e) => !staleIds.has(e.id),
          );
          (hostForStale as MutableHostWorkspaceField).workspaceEntries =
            nextEntries;
          hostForStale.projects = Array.from(
            new Set(nextEntries.map((e) => e.project)),
          );
        }
      }

      if (
        state.draftSession &&
        state.draftSession.hostId === hostId &&
        Boolean(state.draftSession.cwd) &&
        (workspacePathKey(state.draftSession.cwd) === normalizedTarget ||
          workspacePathKey(state.draftSession.cwd) === normalizedRemoved)
      ) {
        const host = state.hosts.find((h) => h.id === hostId);
        await switchDraftToNextWorkspace(hostId, host, normalizedTarget);
      } else if (
        state.draftSession &&
        state.draftSession.hostId === hostId &&
        state.draftSession.draftGit?.mode === "existing-worktree" &&
        state.draftSession.draftGit.worktreePath &&
        (workspacePathKey(state.draftSession.draftGit.worktreePath) ===
          normalizedTarget ||
          workspacePathKey(state.draftSession.draftGit.worktreePath) ===
            normalizedRemoved)
      ) {
        (state.draftSession as { draftGit?: DraftGitConfig }).draftGit = {
          mode: "local",
        };
      }

      emit();
      if (staleEntries.length > 0) {
        await hydrateAndSync(hostId);
      }
      const refreshRepoRoot = resData?.repoRoot?.trim() || trimmedCwd;
      if (refreshRepoRoot) {
        void extraActions.listWorkspaceWorktrees(hostId, refreshRepoRoot, {
          includeStatus: true,
          refresh: true,
        });
      }
      if (trimmedCwd) {
        void extraActions.refreshWorkspaceGit(hostId, trimmedCwd, {
          mode: "full",
          includeBranches: true,
        });
      }

      return {
        ok: true,
        removedPath,
        ...(resData?.branch ? { branch: resData.branch } : {}),
        ...(resData?.branchDeleted !== undefined
          ? { branchDeleted: resData.branchDeleted }
          : {}),
        ...(resData?.branchDeleteError
          ? { branchDeleteError: resData.branchDeleteError }
          : {}),
        archivedSessionIds,
      };
    },
    acknowledgeBranchDrift(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (!target) return;
      const mutable = target as MutableSessionGitFields;
      if (target.branch) {
        mutable.baselineBranch = target.branch;
      }
      mutable.branchDrift = null;
      emit();
    },
    async setDefaultModel(nodeId, selection) {
      if (!api.runtime?.saveDefaultModel) {
        recordScopedErrorOnState(state, {
          scope: "action",
          hostId: nodeId,
          message: "当前客户端暂不支持保存宿主全局默认模型",
        });
        emit();
        return false;
      }
      const res = await safeInvoke(() =>
        api.runtime?.saveDefaultModel?.({
          nodeId,
          defaultModel: selection,
        }),
      );
      if (!res?.ok) {
        recordError(res, "保存全局默认模型失败", {
          scope: "action",
          hostId: nodeId,
        });
        emit();
        return false;
      }
      const saved =
        res.data?.defaultModel !== undefined
          ? res.data.defaultModel
          : selection;
      if (!state.defaultModelByNode) state.defaultModelByNode = {};
      state.defaultModelByNode[nodeId] = saved;
      if (!state.defaultModelSupportedByNode) {
        state.defaultModelSupportedByNode = {};
      }
      state.defaultModelSupportedByNode[nodeId] = true;
      if (
        state.draftSession &&
        state.draftSession.hostId === nodeId &&
        !state.draftSession.draftModelOverridden
      ) {
        const draftChanged = syncDraftSessionWithRolePreset(state, nodeId);
        if (draftChanged) {
          deps.onRefreshCommands?.(state.draftSession);
        }
      }
      emit();
      return true;
    },
    async selectModel(nodeId, provider, model, reasoningEffort, sessionId) {
      const sid =
        sessionId ??
        state.activeSessionId ??
        state.draftSession?.id ??
        undefined;
      if (!sid) {
        return false;
      }
      const catalogEntry = (state.modelCatalogByNode[nodeId] ?? []).find(
        (m) =>
          m.provider.toLowerCase() === provider.toLowerCase() &&
          m.id.toLowerCase() === model.toLowerCase(),
      );
      const effectiveEffort = reasoningEffort
        ? alignEffortForModelCatalogEntry(catalogEntry, reasoningEffort)
        : undefined;

      if (state.draftSession?.id === sid) {
        const modelChanged =
          state.draftSession.provider !== provider ||
          state.draftSession.model !== model;
        state.draftSession.provider = provider;
        state.draftSession.model = model;
        if (effectiveEffort) state.draftSession.effort = effectiveEffort;
        else if (modelChanged) state.draftSession.effort = undefined;
        const hostRoles = state.rolesByNode?.[nodeId] ?? [];
        const draftRole = findRoleSpecById(
          hostRoles,
          state.draftSession.roleId ?? resolveDefaultRoleId(hostRoles),
        );
        const fallbackDefaults = resolveDefaultModelSelection(state, nodeId);
        state.draftSession.draftModelOverridden = !isMatchingRolePresetSelection({
          role: draftRole,
          models: state.modelCatalogByNode[nodeId] ?? [],
          activeProvider: fallbackDefaults.provider,
          activeModel: fallbackDefaults.model,
          effortByModel: state.effortByModel,
          selection: {
            provider,
            model,
            effort: state.draftSession.effort,
          },
        });
        if (
          state.draftSession.draftAdditionalDirectories &&
          state.draftSession.draftAdditionalDirectories.length > 0
        ) {
          const nextCaps = resolveSessionRuntimeCapabilities(
            state.draftSession,
            state.externalEnginesByNode?.[nodeId],
            state.runtimeEnginesByNode?.[nodeId],
          );
          if (nextCaps.supportsAdditionalDirectories !== true) {
            state.draftSession.draftAdditionalDirectories = undefined;
            emitInfoToast("当前引擎不支持附加参考目录，已自动清空");
          }
        }
        if (effectiveEffort) {
          state.effortByModel[`${provider}/${model}`] = effectiveEffort;
          void safeInvoke(() =>
            api.config?.update({ effortByModel: state.effortByModel }),
          );
        }
        emit();
        deps.onRefreshCommands?.(state.draftSession);
        return true;
      }
      const existingTarget = state.sessions.find((s) => s.id === sid);
      if (existingTarget?.archived) {
        return false;
      }

      const providerAdapter = runtimeRegistry.adapterForProvider(provider);
      const sessionAdapter = existingTarget
        ? runtimeRegistry.adapterForSession(existingTarget.id, existingTarget)
        : undefined;
      const engineMismatch = Boolean(
        existingTarget &&
          sessionAdapter &&
          sessionAdapter.id !== providerAdapter.id,
      );

      if (engineMismatch) {
        recordScopedErrorOnState(state, {
          scope: "action",
          hostId: nodeId,
          sessionId: sid,
          message:
            "已创建的会话无法切换底层引擎，请新建会话后再选择目标引擎",
        });
        emit();
        return false;
      }

      const res = await providerAdapter.selectModel({
        nodeId,
        provider,
        model,
        ...(effectiveEffort ? { reasoningEffort: effectiveEffort } : {}),
        sessionId: sid,
      });
      if (!res?.ok) {
        recordError(
          res,
          providerAdapter.id === "dsh" ? "切换模型失败" : "切换外部引擎模型失败",
        );
        return false;
      }
      const resData =
        res.data && typeof res.data === "object"
          ? (res.data as Record<string, unknown>)
          : undefined;
      const resSession =
        resData?.session && typeof resData.session === "object"
          ? (resData.session as Record<string, unknown>)
          : undefined;
      const appliedProvider =
        (typeof resSession?.provider === "string" && resSession.provider.trim()) ||
        (typeof resData?.provider === "string" && resData.provider.trim()) ||
        provider;
      const appliedModel =
        (typeof resSession?.model === "string" && resSession.model.trim()) ||
        (typeof resData?.model === "string" && resData.model.trim()) ||
        model;
      const appliedEffort =
        (typeof resSession?.effort === "string" && resSession.effort.trim()) ||
        (typeof resData?.reasoningEffort === "string" &&
          resData.reasoningEffort.trim()) ||
        effectiveEffort;
      if (existingTarget) {
        const modelChanged =
          existingTarget.provider !== appliedProvider ||
          existingTarget.model !== appliedModel;
        existingTarget.provider = appliedProvider;
        existingTarget.model = appliedModel;
        if (appliedEffort) existingTarget.effort = appliedEffort;
        else if (modelChanged) existingTarget.effort = undefined;
        if (Array.isArray(resSession?.configOptions)) {
          existingTarget.configOptions =
            resSession.configOptions as SessionItem["configOptions"];
        } else if (Array.isArray(resData?.configOptions)) {
          existingTarget.configOptions =
            resData.configOptions as SessionItem["configOptions"];
        }
      }
      if (appliedEffort) {
        state.effortByModel[`${appliedProvider}/${appliedModel}`] =
          appliedEffort;
        void safeInvoke(() =>
          api.config?.update({ effortByModel: state.effortByModel }),
        );
      }
      emit();
      return true;
    },
    async updateSettingsNamespace(nodeId, namespace, values, expectedRevision) {
      const req: {
        nodeId: string;
        namespace: string;
        patch: Readonly<Record<string, unknown>>;
        expectedRevision?: number;
      } =
        expectedRevision !== undefined
          ? { nodeId, namespace, patch: values, expectedRevision }
          : { nodeId, namespace, patch: values };
      const res = await safeInvoke(() => api.settings?.update(req));
      if (!res?.ok) {
        recordError(res, "保存宿主设置失败");
        return;
      }
      await hydrateNodeModelsAndSettings(api, state, nodeId);
      emit();
    },
    async updateHubConfig(patch) {
      const ipcPatch: Record<string, unknown> = {};
      if (patch.hubUrl !== undefined) ipcPatch.hubUrl = patch.hubUrl;
      if (patch.deviceLabel !== undefined) ipcPatch.deviceLabel = patch.deviceLabel;
      if (patch.directNodes !== undefined) {
        ipcPatch.directNodes = patch.directNodes.map((n, i) => ({
          id: n.id ?? `direct-${i + 1}`,
          name: n.label,
          url: n.url,
        }));
      }
      const res = await safeInvoke(() => api.config?.update(ipcPatch));
      if (!res?.ok) {
        recordError(res, "更新 Hub 配置失败");
        return;
      }
      await refreshLiveState();
    },
    async setZoomFactor(zoom) {
      const res = await safeInvoke(() =>
        api.view?.setZoom({ zoomFactor: zoom }),
      );
      if (!res?.ok) {
        recordError(res, "调整缩放比例失败");
        return;
      }
      state.zoomFactor = res.data?.zoomFactor ?? zoom;
      emit();
    },
    async setThemePreference(theme) {
      const res = await safeInvoke(() => api.config?.update({ theme }));
      if (!res?.ok) {
        recordError(res, "保存主题偏好失败");
        return;
      }
      state.themePreference = theme;
      emit();
    },
    async setDefaultDensity(density) {
      const res = await safeInvoke(() =>
        api.config?.update({ defaultDensity: density }),
      );
      if (!res?.ok) {
        recordError(res, "保存阅读密度偏好失败");
        return;
      }
      state.defaultDensity = density;
      emit();
    },
    async hideHost(hostId) {
      const res = await safeInvoke(() => api.hosts?.hide({ nodeId: hostId }));
      if (!res?.ok || !res.data) {
        recordError(res, "隐藏宿主失败");
        return;
      }
      applyPublicConfig(state, res.data.config);
      applyCoordinator(res.data.snapshot, false);
    },
    async unhideHost(hostId) {
      const res = await safeInvoke(() => api.hosts?.unhide({ nodeId: hostId }));
      if (!res?.ok || !res.data) {
        recordError(res, "恢复显示宿主失败");
        return;
      }
      applyPublicConfig(state, res.data.config);
      applyCoordinator(res.data.snapshot, false);
      await hydrateAndSync(hostId);
    },
    async removeHost(hostId) {
      const res = await safeInvoke(() => api.hosts?.remove({ nodeId: hostId }));
      if (!res?.ok || !res.data) {
        recordError(res, "移除宿主失败");
        return;
      }
      applyPublicConfig(state, res.data.config);
      const prevSessions = [...state.sessions];
      const removedIds: string[] = [];
      for (const s of state.sessions) {
        if (s.hostId === hostId) {
          removedIds.push(s.id);
          acpPoller?.stopPolling(s.id);
          delete state.messagesBySession[s.id];
          if (state.historyStatusBySession) {
            delete state.historyStatusBySession[s.id];
          }
          delete state.pendingApprovalsBySession[s.id];
          delete state.pendingQuestionsBySession[s.id];
          if (state.queuedMessagesBySession) {
            delete state.queuedMessagesBySession[s.id];
          }
          if (state.commandsBySessionKey) {
            delete state.commandsBySessionKey[s.id];
          }
          clearSessionErrorsOnState(state, s.id, { includeAction: true });
        }
      }
      state.sessions = state.sessions.filter((s) => s.hostId !== hostId);
      if (state.draftSession?.hostId === hostId) {
        delete state.messagesBySession[state.draftSession.id];
        state.draftSession = null;
      }
      clearHostErrorsOnState(state, hostId);
      purgeHostWorktreesFromCache(state, hostId);
      deps.onHostRemoved?.(hostId);
      const transition = reconcileActiveSession(state, {
        affectedSessionIds: new Set(removedIds),
        prevSessions,
      });
      if (transition.changed) {
        onActiveSessionTransition?.(transition);
      }
      applyCoordinator(res.data.snapshot, false);
    },
    dismissError() {
      if (state.bootStatus === "error") {
        state.bootStatus = "ready";
      }
      const store = getAttachedScopedErrorStore(state);
      if (store) {
        const view = resolveActiveViewScope(state);
        const visible = store.getVisibleErrorsForView(view);
        for (const entry of visible) {
          store.dismissError(entry.id);
          if (entry.id === "global:hub") {
            state.hubError = null;
          }
        }
        if (visible.length === 0 && state.hubError) {
          state.hubError = null;
        }
      } else {
        state.lastError = null;
        state.hubError = null;
      }
      emit();
    },
    dismissSessionError(sessionId) {
      clearSessionErrorsOnState(state, sessionId, { includeAction: true });
      emit();
    },
    async getWorkspaceDiff(nodeId, _workspaceId, opts) {
      const mode =
        opts?.mode ?? (opts?.seq !== undefined ? "turn" : "working-tree");
      const explicitSid = opts?.sessionId?.trim() || undefined;
      const explicitCwd = opts?.cwd?.trim() || undefined;
      // When explicit cwd is supplied without an explicit sessionId (except turn mode),
      // route directly via (hostId, cwd) and never silently fall back to state.activeSessionId.
      const rawSid =
        explicitSid ??
        (explicitCwd && mode !== "turn"
          ? undefined
          : state.activeSessionId?.trim() || undefined);
      const isDraft = Boolean(
        isDraftSessionId(rawSid) ||
          (!rawSid &&
            !explicitCwd &&
            state.draftSession &&
            !state.activeSessionId),
      );
      const sid = rawSid && !isDraftSessionId(rawSid) ? rawSid : undefined;
      const matchedSession = rawSid
        ? state.sessions.find((s) => s.id === rawSid)
        : undefined;
      const effectiveNodeId =
        opts?.hostId?.trim() ||
        nodeId?.trim() ||
        matchedSession?.hostId ||
        (isDraft ? state.draftSession?.hostId : undefined) ||
        state.activeWorkspace?.hostId ||
        "";
      const effectiveSubagentTurns =
        opts?.subagentTurns !== undefined
          ? opts.subagentTurns
          : mode === "turn" && opts?.seq !== undefined
            ? matchedSession?.turnChanges?.find((c) => c.seq === opts.seq)
                ?.subagentTurns
            : undefined;
      const effectiveCwd =
        explicitCwd ||
        (mode === "working-tree"
          ? matchedSession?.cwd ||
            (isDraft ? state.draftSession?.cwd : undefined) ||
            state.activeWorkspace?.worktreePath ||
            state.activeWorkspace?.cwd ||
            undefined
          : (effectiveSubagentTurns && effectiveSubagentTurns.length > 0) ||
              opts?.sourceSessionId
            ? matchedSession?.cwd || undefined
            : undefined);
      const req = {
        nodeId: effectiveNodeId,
        ...(sid ? { sessionId: sid } : {}),
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        seq: opts?.seq,
        mode,
        path: opts?.path,
        oldPath: opts?.oldPath,
        summaryOnly: opts?.summaryOnly,
        ...(opts?.fingerprintOnly ? { fingerprintOnly: true } : {}),
        fileIndex: opts?.fileIndex,
        ...(effectiveSubagentTurns && effectiveSubagentTurns.length > 0
          ? { subagentTurns: effectiveSubagentTurns }
          : {}),
        ...(opts?.sourceSessionId
          ? { sourceSessionId: opts.sourceSessionId }
          : {}),
        ...(opts?.sourceTurnSeq !== undefined
          ? { sourceTurnSeq: opts.sourceTurnSeq }
          : {}),
        ...(opts?.sourceFileIndex !== undefined
          ? { sourceFileIndex: opts.sourceFileIndex }
          : {}),
      };
      const res = await safeInvoke(() => api.workspace?.diff(req));
      if (!res?.ok)
        throw new Error(
          res?.error ? formatUserError(res.error) : "获取工作区变更失败",
        );
      return normalizeWorkspaceDiff(res.data);
    },
    async getWorkspaceFiles(nodeId, dir, sessionId, opts) {
      const explicitSid = sessionId?.trim() || undefined;
      const explicitCwd = opts?.cwd?.trim() || undefined;
      const rawSid =
        explicitSid ??
        (explicitCwd ? undefined : state.activeSessionId?.trim() || undefined);
      const isDraft = Boolean(
        isDraftSessionId(rawSid) ||
          (!rawSid &&
            !explicitCwd &&
            state.draftSession &&
            !state.activeSessionId),
      );
      const effectiveSessionId =
        rawSid && !isDraftSessionId(rawSid) ? rawSid : undefined;
      const matchedSession = rawSid
        ? state.sessions.find((s) => s.id === rawSid)
        : undefined;
      const effectiveNodeId =
        opts?.hostId?.trim() ||
        nodeId?.trim() ||
        matchedSession?.hostId ||
        (isDraft ? state.draftSession?.hostId : undefined) ||
        state.activeWorkspace?.hostId ||
        "";
      const effectiveCwd =
        explicitCwd ||
        matchedSession?.cwd ||
        (isDraft ? state.draftSession?.cwd : undefined) ||
        state.activeWorkspace?.worktreePath ||
        state.activeWorkspace?.cwd ||
        undefined;
      const trimmed =
        typeof dir === "string" ? dir.trim().replace(/^\/+|\/+$/g, "") : "";
      const relDir = !trimmed || trimmed === "." ? "" : trimmed;
      const trimmedQuery = opts?.query?.trim() || undefined;
      const res = await safeInvoke(() =>
        api.workspace?.files({
          nodeId: effectiveNodeId,
          ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          dir: relDir,
          ...(opts?.includeExternalSymlinks
            ? { includeExternalSymlinks: true }
            : {}),
          ...(opts?.recursive ? { recursive: true } : {}),
          ...(trimmedQuery ? { query: trimmedQuery } : {}),
          ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
          ...(opts?.filesOnly !== undefined
            ? { filesOnly: opts.filesOnly }
            : {}),
        }),
      );
      if (!res?.ok) throw new Error(formatUserError(res?.code || res?.error));
      return normalizeWorkspaceFiles(res.data, {
        preserveOrder: Boolean(trimmedQuery),
      });
    },
    async searchWorkspaceFiles(nodeId, sessionId, opts) {
      const explicitSid = sessionId?.trim() || undefined;
      const explicitCwd = opts?.cwd?.trim() || undefined;
      const rawSid =
        explicitSid ??
        (explicitCwd ? undefined : state.activeSessionId?.trim() || undefined);
      const isDraft = Boolean(
        isDraftSessionId(rawSid) ||
          (!rawSid &&
            !explicitCwd &&
            state.draftSession &&
            !state.activeSessionId),
      );
      const effectiveSessionId =
        rawSid && !isDraftSessionId(rawSid) ? rawSid : undefined;
      const matchedSession = rawSid
        ? state.sessions.find((s) => s.id === rawSid)
        : undefined;
      const effectiveNodeId =
        opts?.hostId?.trim() ||
        nodeId?.trim() ||
        matchedSession?.hostId ||
        (isDraft ? state.draftSession?.hostId : undefined) ||
        state.activeWorkspace?.hostId ||
        "";
      const effectiveCwd =
        explicitCwd ||
        matchedSession?.cwd ||
        (isDraft ? state.draftSession?.cwd : undefined) ||
        state.activeWorkspace?.worktreePath ||
        state.activeWorkspace?.cwd ||
        undefined;
      const trimmedDir =
        typeof opts?.dir === "string"
          ? opts.dir.trim().replace(/^\/+|\/+$/g, "")
          : "";
      const relDir = !trimmedDir || trimmedDir === "." ? "" : trimmedDir;
      const trimmedQuery = opts?.query?.trim() || undefined;
      const res = await safeInvoke(() =>
        api.workspace?.files({
          nodeId: effectiveNodeId,
          ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          dir: relDir,
          recursive: true,
          filesOnly: opts?.filesOnly ?? true,
          ...(trimmedQuery ? { query: trimmedQuery } : {}),
          ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
        }),
      );
      if (!res?.ok) throw new Error(formatUserError(res?.code || res?.error));
      return normalizeWorkspaceFilesResponse(res.data, {
        preserveOrder: Boolean(trimmedQuery),
      });
    },
    async readWorkspaceFile(nodeId, path, sessionId, opts) {
      const explicitSid = sessionId?.trim() || undefined;
      const explicitCwd = opts?.cwd?.trim() || undefined;
      const rawSid =
        explicitSid ??
        (explicitCwd ? undefined : state.activeSessionId?.trim() || undefined);
      const isDraft = Boolean(
        isDraftSessionId(rawSid) ||
          (!rawSid &&
            !explicitCwd &&
            state.draftSession &&
            !state.activeSessionId),
      );
      const effectiveSessionId =
        rawSid && !isDraftSessionId(rawSid) ? rawSid : undefined;
      const matchedSession = rawSid
        ? state.sessions.find((s) => s.id === rawSid)
        : undefined;
      const effectiveNodeId =
        opts?.hostId?.trim() ||
        nodeId?.trim() ||
        matchedSession?.hostId ||
        (isDraft ? state.draftSession?.hostId : undefined) ||
        state.activeWorkspace?.hostId ||
        "";
      const effectiveCwd =
        explicitCwd ||
        matchedSession?.cwd ||
        (isDraft ? state.draftSession?.cwd : undefined) ||
        state.activeWorkspace?.worktreePath ||
        state.activeWorkspace?.cwd ||
        undefined;
      const res = await safeInvoke(() =>
        api.workspace?.readFile({
          nodeId: effectiveNodeId,
          ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          path,
          ...(opts?.offset !== undefined ? { offset: opts.offset } : {}),
          ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
          ...(opts?.startLine !== undefined
            ? { startLine: opts.startLine }
            : {}),
          ...(opts?.endLine !== undefined ? { endLine: opts.endLine } : {}),
        }),
      );
      if (!res?.ok) throw new Error(formatUserError(res?.code || res?.error));
      return normalizeWorkspaceFileText(res.data);
    },
    async readWorkspaceFileDetail(nodeId, path, sessionId, opts) {
      const explicitSid = sessionId?.trim() || undefined;
      const explicitCwd = opts?.cwd?.trim() || undefined;
      const rawSid =
        explicitSid ??
        (explicitCwd ? undefined : state.activeSessionId?.trim() || undefined);
      const isDraft = Boolean(
        isDraftSessionId(rawSid) ||
          (!rawSid &&
            !explicitCwd &&
            state.draftSession &&
            !state.activeSessionId),
      );
      const effectiveSessionId =
        rawSid && !isDraftSessionId(rawSid) ? rawSid : undefined;
      const matchedSession = rawSid
        ? state.sessions.find((s) => s.id === rawSid)
        : undefined;
      const effectiveNodeId =
        opts?.hostId?.trim() ||
        nodeId?.trim() ||
        matchedSession?.hostId ||
        (isDraft ? state.draftSession?.hostId : undefined) ||
        state.activeWorkspace?.hostId ||
        "";
      const effectiveCwd =
        explicitCwd ||
        matchedSession?.cwd ||
        (isDraft ? state.draftSession?.cwd : undefined) ||
        state.activeWorkspace?.worktreePath ||
        state.activeWorkspace?.cwd ||
        undefined;
      const res = await safeInvoke(() =>
        api.workspace?.readFile({
          nodeId: effectiveNodeId,
          ...(effectiveSessionId ? { sessionId: effectiveSessionId } : {}),
          ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
          path,
          ...(opts?.offset !== undefined ? { offset: opts.offset } : {}),
          ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
          ...(opts?.startLine !== undefined
            ? { startLine: opts.startLine }
            : {}),
          ...(opts?.endLine !== undefined ? { endLine: opts.endLine } : {}),
          ...(opts?.includeMedia ? { includeMedia: true } : {}),
        }),
      );
      if (!res?.ok) throw new Error(formatUserError(res?.code || res?.error));
      return normalizeWorkspaceFileDetail(res.data, path);
    },
    async writeWorkspaceFile(nodeId, req, opts) {
      const explicitSid = opts?.sessionId?.trim() || undefined;
      const matchedSession = explicitSid
        ? state.sessions.find((s) => s.id === explicitSid)
        : undefined;
      const effectiveNodeId =
        opts?.hostId?.trim() ||
        nodeId?.trim() ||
        matchedSession?.hostId ||
        state.activeWorkspace?.hostId ||
        "";
      const effectiveCwd =
        req.cwd?.trim() ||
        matchedSession?.cwd ||
        state.activeWorkspace?.worktreePath ||
        state.activeWorkspace?.cwd ||
        "";
      if (!api.workspace?.writeFile) {
        return {
          ok: false,
          code: "UNSUPPORTED",
          error: "当前宿主暂不支持直接编辑并保存工作区文件",
        };
      }
      if (!effectiveCwd) {
        return {
          ok: false,
          code: "INVALID_ARGUMENT",
          error: "缺少工作区路径，无法保存文件",
        };
      }
      const res = await safeInvoke(() =>
        api.workspace?.writeFile?.({
          nodeId: effectiveNodeId,
          cwd: effectiveCwd,
          path: req.path,
          content: req.content,
          ...(req.expectedMtimeMs !== undefined
            ? { expectedMtimeMs: req.expectedMtimeMs }
            : {}),
          ...(req.expectedSha256 !== undefined
            ? { expectedSha256: req.expectedSha256 }
            : {}),
        }),
      );
      if (!res?.ok || !res.data) {
        const details = res?.details;
        const currentMtimeMs =
          typeof details?.currentMtimeMs === "number" &&
          Number.isFinite(details.currentMtimeMs)
            ? details.currentMtimeMs
            : undefined;
        const currentSha256 =
          typeof details?.currentSha256 === "string" && details.currentSha256
            ? details.currentSha256
            : undefined;
        const code = res?.code;
        const error =
          code === "FILE_CONFLICT"
            ? "文件已被外部修改，请刷新后再保存或强制覆盖"
            : code === "WORK_UNSUPPORTED" ||
                code === "UNSUPPORTED" ||
                code === "UNSUPPORTED_METHOD"
              ? "当前节点版本暂不支持直接保存文件，请升级宿主端"
              : res?.error && /[\u4e00-\u9fff]/.test(res.error)
                ? res.error
                : formatUserError(res?.error || code || "保存文件失败");
        return {
          ok: false,
          ...(code ? { code } : {}),
          error,
          ...(currentMtimeMs !== undefined ? { currentMtimeMs } : {}),
          ...(currentSha256 ? { currentSha256 } : {}),
        };
      }
      bumpDiffRevision(state, effectiveNodeId, effectiveCwd);
      emit();
      return { ok: true, result: res.data };
    },
    async readHostFile(nodeId, path, opts) {
      const effectiveNodeId =
        nodeId?.trim() ||
        state.activeWorkspace?.hostId ||
        state.hosts[0]?.id ||
        "";
      if (!api.workspace?.readHostFile) {
        return {
          ok: false,
          code: "UNSUPPORTED",
          error: "当前宿主暂不支持外部文件预览",
        };
      }
      const res = await safeInvoke(() =>
        api.workspace?.readHostFile?.({
          nodeId: effectiveNodeId,
          path,
          ...(opts?.cwd ? { cwd: opts.cwd } : {}),
          ...(opts?.startLine !== undefined
            ? { startLine: opts.startLine }
            : {}),
          ...(opts?.endLine !== undefined ? { endLine: opts.endLine } : {}),
          ...(opts?.includeMedia ? { includeMedia: true } : {}),
        }),
      );
      if (!res?.ok || !isRec(res.data)) {
        const rawErr = res?.error;
        const formatted =
          rawErr && /[\u4e00-\u9fff]/.test(rawErr)
            ? rawErr
            : formatUserError(res?.error || res?.code);
        return {
          ok: false,
          code: res?.code,
          error: formatted,
        };
      }
      const data = res.data;
      const resolvedPath =
        typeof data.path === "string" && data.path.trim()
          ? data.path.trim()
          : path;
      const parentDir =
        typeof data.parentDir === "string" ? data.parentDir : "";
      return {
        ok: true,
        file: {
          path: resolvedPath,
          parentDir,
          text: typeof data.text === "string" ? data.text : null,
          binary: data.binary === true,
          truncated: data.truncated === true,
          totalLines:
            typeof data.totalLines === "number" ? data.totalLines : 0,
          lines: typeof data.lines === "number" ? data.lines : 0,
          ...(typeof data.startLine === "number"
            ? { startLine: data.startLine }
            : {}),
          ...(typeof data.endLine === "number"
            ? { endLine: data.endLine }
            : {}),
          eof: data.eof !== false,
          size: typeof data.size === "number" ? data.size : 0,
          ...(typeof data.mtimeMs === "number"
            ? { mtimeMs: data.mtimeMs }
            : {}),
          ...(typeof data.mimeType === "string" && data.mimeType
            ? { mimeType: data.mimeType }
            : {}),
          ...(typeof data.imageBase64 === "string" && data.imageBase64
            ? { imageBase64: data.imageBase64 }
            : {}),
          ...(typeof data.oversized === "boolean"
            ? { oversized: data.oversized }
            : {}),
          ...(typeof data.maxImageBytes === "number"
            ? { maxImageBytes: data.maxImageBytes }
            : {}),
        },
      };
    },
    async listHostFiles(nodeId, dir) {
      const effectiveNodeId =
        nodeId?.trim() ||
        state.activeWorkspace?.hostId ||
        state.hosts[0]?.id ||
        "";
      if (!api.workspace?.hostFiles) {
        return {
          ok: false,
          code: "UNSUPPORTED",
          error: "当前宿主暂不支持外部目录浏览",
        };
      }
      const res = await safeInvoke(() =>
        api.workspace?.hostFiles?.({
          nodeId: effectiveNodeId,
          ...(dir ? { dir } : {}),
        }),
      );
      if (!res?.ok || !isRec(res.data)) {
        const rawErr = res?.error;
        const formatted =
          rawErr && /[\u4e00-\u9fff]/.test(rawErr)
            ? rawErr
            : formatUserError(res?.error || res?.code);
        return {
          ok: false,
          code: res?.code,
          error: formatted,
        };
      }
      const data = res.data;
      const resolvedDir =
        typeof data.dir === "string" ? data.dir : (dir ?? "");
      const parentDir =
        typeof data.parentDir === "string" ? data.parentDir : null;
      const home = typeof data.home === "string" ? data.home : "";
      const rawEntries = Array.isArray(data.entries) ? data.entries : [];
      const entries = rawEntries.flatMap((entry) => {
        if (!isRec(entry)) return [];
        const name = typeof entry.name === "string" ? entry.name : "";
        const entryPath = typeof entry.path === "string" ? entry.path : "";
        const entryType = entry.type;
        if (
          !name ||
          !entryPath ||
          (entryType !== "directory" && entryType !== "file")
        ) {
          return [];
        }
        return [
          {
            name,
            path: entryPath,
            kind: (entryType === "directory" ? "dir" : "file") as
              | "dir"
              | "file",
            ...(typeof entry.size === "number" ? { size: entry.size } : {}),
            ...(entry.symlink === true ? { symlink: true as const } : {}),
            ...(typeof entry.resolvedPath === "string" && entry.resolvedPath
              ? { resolvedPath: entry.resolvedPath }
              : {}),
          },
        ];
      });
      return {
        ok: true,
        listing: {
          dir: resolvedDir,
          parentDir,
          home,
          entries,
          truncated: data.truncated === true,
        },
      };
    },
    async reconnectHost(hostId) {
      const store = getAttachedScopedErrorStore(state);
      if (store) {
        clearHostErrorsOnState(state, hostId);
      } else {
        state.lastError = null;
      }
      emit();
      const res = await safeInvoke(() =>
        api.nodes?.reconnect
          ? api.nodes.reconnect(hostId)
          : api.nodes?.refresh(),
      );
      if (!res?.ok) {
        recordError(res, "重连节点失败", { scope: "host", hostId });
        return;
      }
      if (res.data) applyCoordinator(res.data, false);
      const host = state.hosts.find((h) => h.id === hostId);
      if (!host || host.status !== "online") {
        recordError(undefined, "重连节点失败", { scope: "host", hostId });
        return;
      }
      if (state.workByNode?.[hostId]?.status === "offline") {
        state.workByNode[hostId] = {
          ...state.workByNode[hostId],
          status: "idle",
          error: null,
        };
        emit();
      }
      await hydrateAndSync(hostId);
      const active = state.activeSessionId
        ? state.sessions.find((s) => s.id === state.activeSessionId)
        : undefined;
      if (
        active &&
        active.hostId === hostId &&
        !active.archived &&
        followActive
      ) {
        await followActive(hostId, active.id);
      }
    },
    async resyncHost(hostId) {
      const host = state.hosts.find((h) => h.id === hostId);
      if (!host || host.status !== "online") {
        await extraActions.reconnectHost(hostId);
        return;
      }
      clearHostErrorsOnState(state, hostId);
      await hydrateAndSync(hostId, { awaitTier2: true });
      const active = state.activeSessionId
        ? state.sessions.find((s) => s.id === state.activeSessionId)
        : undefined;
      if (
        active &&
        active.hostId === hostId &&
        !active.archived &&
        !active.isDraft &&
        followActive
      ) {
        await followActive(hostId, active.id);
      }
    },
    async refreshWorkbench() {
      await refreshLiveState();
      const onlineVisible = state.hosts.filter(
        (h) => h.status === "online" && h.lifecycle !== "hidden",
      );
      await Promise.all(
        onlineVisible.map((h) => hydrateAndSync(h.id, { awaitTier2: true })),
      );
      const active = state.activeSessionId
        ? state.sessions.find((s) => s.id === state.activeSessionId)
        : undefined;
      if (active && !active.archived && !active.isDraft && followActive) {
        const activeHost = state.hosts.find((h) => h.id === active.hostId);
        if (activeHost?.status === "online") {
          await followActive(active.hostId, active.id);
        }
      }
    },
    async copyPublicKey() {
      if (api.copyPublicKey) {
        await api.copyPublicKey().catch(() => undefined);
        return true;
      }
      if (state.publicKeyPem) return writeClipboardText(state.publicKeyPem);
      return false;
    },
  };
  return extraActions;
}
