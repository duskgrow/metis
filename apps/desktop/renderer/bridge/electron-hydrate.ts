import {
  parseHostSessionSubagentSource,
  type HostMcpCatalogResponse,
  type HostSessionSummary,
} from "@metis/protocol/runtime";
import {
  buildWorkspaceEntries,
  bumpDiffRevision,
  DEFAULT_SESSION_TITLE,
  diffRevisionKey,
  extractCredentialRefs,
  formatRelativeTime,
  normalizeConfigurableProviders,
  normalizeMcpStatus,
  normalizeModelCatalog,
  normalizeSessions,
  normalizeSettingsDescribe,
  normalizeWorkspaces,
  type NormalizedWorkspaceData,
} from "./dsh-normalizers";

export { diffRevisionKey };
import { mergeSessionTelemetry } from "./dsh-telemetry";
import {
  buildExternalModelEntries,
  normalizeAcpConfigOptions,
  normalizeAcpPendingElicitation,
  normalizeAcpPlanSnapshot,
} from "./electron-acp";
import { slashCommandsSignature } from "./slash-commands";
import {
  safeInvoke,
  type ElectronDesktopApi,
  type ElectronPublicConfig,
} from "./electron-ipc-types";
import { formatUserError } from "./error-messages";
import {
  isInternalMetisControlCwd,
  isInternalMetisSidecarCwd,
  isLikelyManagedWorktreePath,
  pathBaseName,
  resolveMainRepoRootFromGit,
  sameWorkspacePath,
  workspaceGitKey,
} from "./path-utils";
import { syncDraftSessionWithRolePreset } from "./role-preset-utils";
import {
  mapAcpConfigOptionsToMode,
  normalizePermissionMode,
} from "./permission-modes";
import {
  convertExternalEngineToProviderQuota,
  replaceNodeQuotas,
} from "./quota-store";
import {
  applyHostTelemetryToTelemetry,
  applyHostUsageToTelemetry,
  extractConfigModelAndEffort,
} from "./runtime-events";
import {
  clearHostErrorsOnState,
  clearSessionErrorsOnState,
  recordScopedErrorOnState,
} from "./scoped-error-store";
import {
  propagateArchivedToDescendants,
} from "./session-tree";
import type {
  DesktopSnapshot,
  ExternalEngineInfo,
  HostHydrationState,
  HostNode,
  ModelCatalogEntry,
  SessionItem,
  SessionStatus,
  SessionTelemetry,
  WorkspaceEntry,
} from "./types";

export interface HydrateNodeOptions {
  readonly abortingSessions?: Map<string, number>;
  readonly optimisticRunningUntil?: Map<string, number>;
  readonly now?: () => number;
  readonly onSessionsRemoved?: (
    nodeId: string,
    sessionIds: readonly string[],
  ) => void;
  readonly fetchStartedAtMs?: number;
  readonly allowApprovalPruning?: boolean;
  readonly shouldPreserveSession?: (
    session: SessionItem,
    fetchStartedAtMs: number,
  ) => boolean;
  readonly onAuthoritativeSessionIds?: (sessionIds: ReadonlySet<string>) => void;
  /**
   * Optional monotonic catalog cursor gate evaluated BEFORE applying unified
   * `runtime:sessions` results. Returning `false` skips overwriting `state.sessions`
   * when a newer catalog push has already been applied while Tier-1 was in flight.
   */
  readonly shouldApplyCatalogSeq?: (catalogSeq: number) => boolean;
}

export interface HydrateTier1Result {
  readonly wsData: NormalizedWorkspaceData;
  readonly routableProviders: ReadonlySet<string>;
  readonly failuresByProvider: Readonly<Record<string, string>>;
  readonly catalogSeq?: number;
}

export function ensureHostHydration(
  state: DesktopSnapshot,
  nodeId: string,
): HostHydrationState {
  if (!state.hostHydrationByNode) state.hostHydrationByNode = {};
  let entry = state.hostHydrationByNode[nodeId];
  if (!entry) {
    entry = {
      tier1: "idle",
      tier2: "idle",
      workspacesLoaded: false,
      sessionsLoaded: false,
      modelsLoaded: false,
    };
    state.hostHydrationByNode[nodeId] = entry;
  }
  return entry;
}

export function buildInitialLiveSnapshot(): DesktopSnapshot {
  return {
    fixture: "normal",
    isLiveMode: true,
    bootStatus: "booting",
    hostHydrationByNode: {},
    historyStatusBySession: {},
    zoomFactor: 1,
    themePreference: "system",
    defaultDensity: "standard",
    hiddenHostIds: [],
    effortByModel: {},
    modelCatalogByNode: {},
    defaultModelByNode: {},
    defaultModelSupportedByNode: {},
    providersByNode: {},
    mcpServersByNode: {},
    mcpCatalogByNode: {},
    externalEnginesByNode: {},
    quotaByNodeSource: {},
    activeProvider: undefined,
    commandsBySessionKey: {},
    runtimeEnginesByNode: {},
    rolesByNode: {},
    permissionsBaselineByNode: {},
    envSettingsByNode: {},
    lastError: null,
    sessionErrorsBySession: {},
    scopedErrors: [],
    hubError: null,
    hosts: [],
    sessions: [],
    draftSession: null,
    activeSessionId: null,
    activeWorkspace: null,
    messagesBySession: {},
    pendingApprovalsBySession: {},
    pendingQuestionsBySession: {},
    queuedMessagesBySession: {},
    workItems: [],
    identityFingerprint: "",
    deviceId: "",
    deviceLabel: "",
    publicKeyPem: undefined,
    hubUrl: "",
    hubConnected: false,
    directNodes: [],
    settingsByNode: {},
    terminals: [],
    gitStatusByCwd: {},
    worktreesByRepo: {},
    diffRevisionByCwd: {},
    lastUndoArchive: null,
  };
}

export function applyPublicConfig(
  state: DesktopSnapshot,
  cfg: ElectronPublicConfig,
): void {
  if (cfg.hubUrl !== undefined) state.hubUrl = cfg.hubUrl;
  if (cfg.publicKeyPem) state.publicKeyPem = cfg.publicKeyPem;
  if (cfg.deviceId) {
    state.deviceId = cfg.deviceId;
    state.identityFingerprint = `ed25519:${cfg.deviceId.slice(0, 19)}`;
  }
  if (cfg.deviceLabel !== undefined) state.deviceLabel = cfg.deviceLabel;
  if (cfg.directNodes) {
    state.directNodes = cfg.directNodes.map((n) => ({
      id: n.id,
      label: n.name,
      url: n.url,
    }));
  }
  if (typeof cfg.zoomFactor === "number" && Number.isFinite(cfg.zoomFactor)) {
    state.zoomFactor = cfg.zoomFactor;
  }
  if (cfg.theme === "system" || cfg.theme === "light" || cfg.theme === "dark") {
    state.themePreference = cfg.theme;
  }
  if (
    cfg.defaultDensity === "compact" ||
    cfg.defaultDensity === "standard" ||
    cfg.defaultDensity === "detailed"
  ) {
    state.defaultDensity = cfg.defaultDensity;
  }
  if (Array.isArray(cfg.hiddenNodeIds)) {
    state.hiddenHostIds = [...cfg.hiddenNodeIds];
  }
  if (cfg.effortByModel && typeof cfg.effortByModel === "object") {
    state.effortByModel = { ...cfg.effortByModel };
  }
}

function hasActiveWindow(
  map: Map<string, number> | undefined,
  sessionId: string,
  now: number,
): boolean {
  if (!map) return false;
  const until = map.get(sessionId);
  if (until === undefined) return false;
  if (now >= until) {
    map.delete(sessionId);
    return false;
  }
  return true;
}

export function mergeNodeSessions(
  existing: SessionItem[],
  nodeId: string,
  incoming: SessionItem[],
  state: DesktopSnapshot,
  opts?: HydrateNodeOptions,
): SessionItem[] {
  const now = opts?.now ? opts.now() : Date.now();
  const host = state.hosts.find((h) => h.id === nodeId);
  const prevMap = new Map(
    existing.filter((s) => s.hostId === nodeId).map((s) => [s.id, s]),
  );
  const incomingIds = new Set(incoming.map((s) => s.id));

  const resolveWorktreeFields = (
    s: SessionItem,
    prev: SessionItem | undefined,
  ): {
    readonly project: string;
    readonly isWorktree?: boolean;
    readonly isManagedWorktree?: boolean;
    readonly repoRoot?: string;
    readonly mainRepoRoot?: string;
    readonly effectiveBranch: string;
    readonly cwdExists?: boolean;
  } => {
    const cachedGit = s.cwd
      ? state.gitStatusByCwd[workspaceGitKey(nodeId, s.cwd)]
      : undefined;
    const wsEntry = s.cwd
      ? host?.workspaceEntries?.find((e) => sameWorkspacePath(e.cwd, s.cwd))
      : undefined;
    const cwdExists =
      s.cwdExists ??
      cachedGit?.pathExists ??
      wsEntry?.pathExists ??
      prev?.cwdExists;
    const isWorktree =
      s.isWorktree ??
      cachedGit?.isWorktree ??
      wsEntry?.isWorktree ??
      prev?.isWorktree;
    const prevMainRoot =
      prev?.mainRepoRoot ??
      (prev?.repoRoot && !sameWorkspacePath(prev.repoRoot, s.cwd)
        ? prev.repoRoot
        : undefined);
    const mainRepoRoot = isWorktree
      ? resolveMainRepoRootFromGit(
          {
            cwd: s.cwd,
            isWorktree: true,
            repoRoot: s.repoRoot,
            mainRepoRoot: s.mainRepoRoot,
          },
          resolveMainRepoRootFromGit(
            cachedGit,
            wsEntry?.mainRepoRoot ?? prevMainRoot,
          ),
        )
      : (s.mainRepoRoot ??
        cachedGit?.mainRepoRoot ??
        s.repoRoot ??
        cachedGit?.repoRoot ??
        prev?.mainRepoRoot ??
        prev?.repoRoot);
    const repoRoot = isWorktree
      ? mainRepoRoot
      : (s.repoRoot ?? cachedGit?.repoRoot ?? prev?.repoRoot);
    const isManagedWorktree =
      s.isManagedWorktree ??
      wsEntry?.isManagedWorktree ??
      prev?.isManagedWorktree ??
      (isWorktree && isLikelyManagedWorktreePath(s.cwd) ? true : undefined);

    let project = s.project;
    if (isWorktree) {
      if (mainRepoRoot) {
        const mainWs =
          host?.workspaceEntries?.find(
            (e) => !e.isWorktree && sameWorkspacePath(e.cwd, mainRepoRoot),
          ) ??
          host?.workspaceEntries?.find((e) =>
            sameWorkspacePath(e.cwd, mainRepoRoot),
          );
        project =
          mainWs?.project ||
          pathBaseName(mainRepoRoot) ||
          prev?.project ||
          s.project;
      } else if (prev?.project && prev.project !== pathBaseName(s.cwd)) {
        project = prev.project;
      }
    }

    const effectiveBranch =
      s.branch || (cachedGit?.isGitRepo ? cachedGit.branch : "") || prev?.branch || "";

    return {
      project,
      isWorktree,
      isManagedWorktree,
      repoRoot,
      mainRepoRoot,
      effectiveBranch,
      cwdExists,
    };
  };

  const mergedIncoming = incoming.map((s) => {
    const prev = prevMap.get(s.id);
    const aborting = hasActiveWindow(opts?.abortingSessions, s.id, now);
    const optimisticRunning = hasActiveWindow(
      opts?.optimisticRunningUntil,
      s.id,
      now,
    );
    const wt = resolveWorktreeFields(s, prev);

    if (!prev) {
      const nextStatus =
        aborting && s.status === "running" ? ("idle" as const) : s.status;
      const baselineBranch =
        s.baselineBranch ??
        (!wt.isWorktree && wt.effectiveBranch ? wt.effectiveBranch : undefined);
      return {
        ...s,
        project: wt.project,
        status: nextStatus,
        branch: wt.effectiveBranch,
        ...(wt.isWorktree !== undefined ? { isWorktree: wt.isWorktree } : {}),
        ...(wt.isManagedWorktree !== undefined
          ? { isManagedWorktree: wt.isManagedWorktree }
          : {}),
        ...(wt.repoRoot ? { repoRoot: wt.repoRoot } : {}),
        ...(wt.mainRepoRoot ? { mainRepoRoot: wt.mainRepoRoot } : {}),
        ...(baselineBranch ? { baselineBranch } : {}),
        ...(wt.cwdExists !== undefined ? { cwdExists: wt.cwdExists } : {}),
        telemetry: mergeSessionTelemetry(undefined, s.telemetry, {
          branch: wt.effectiveBranch || s.telemetry.branch,
        }),
      };
    }
    let nextStatus = s.status;
    if (s.archived) {
      nextStatus = "archived";
      if (state.pendingApprovalsBySession) {
        delete state.pendingApprovalsBySession[s.id];
      }
      if (state.pendingQuestionsBySession) {
        delete state.pendingQuestionsBySession[s.id];
      }
    } else if (aborting) {
      nextStatus = "idle";
    } else if (s.status === "idle") {
      // Authoritative server summary reports settled idle with no pending permissions:
      // prune stale ghost approvals/questions captured BEFORE this fetch started,
      // while never wiping freshly-arrived live WS approvals/questions.
      const fetchStartedAt = opts?.fetchStartedAtMs;
      const allowApprovalPruning = opts?.allowApprovalPruning !== false;
      const existingApproval = state.pendingApprovalsBySession?.[s.id];
      if (
        allowApprovalPruning &&
        existingApproval &&
        (fetchStartedAt === undefined ||
          existingApproval.receivedAtMs === undefined ||
          existingApproval.receivedAtMs < fetchStartedAt)
      ) {
        delete state.pendingApprovalsBySession[s.id];
      }
      const existingQuestion = state.pendingQuestionsBySession?.[s.id];
      if (
        allowApprovalPruning &&
        existingQuestion &&
        (fetchStartedAt === undefined ||
          existingQuestion.receivedAtMs === undefined ||
          existingQuestion.receivedAtMs < fetchStartedAt)
      ) {
        delete state.pendingQuestionsBySession[s.id];
      }
      if (state.pendingApprovalsBySession?.[s.id]) {
        nextStatus = "approval";
      } else if (state.pendingQuestionsBySession?.[s.id]) {
        nextStatus = "question";
      } else if (prev.status === "running" && optimisticRunning) {
        nextStatus = "running";
      } else {
        nextStatus = "idle";
      }
    } else if (
      (prev.status === "approval" &&
        Boolean(state.pendingApprovalsBySession?.[s.id])) ||
      (prev.status === "question" &&
        Boolean(state.pendingQuestionsBySession?.[s.id]))
    ) {
      nextStatus = prev.status;
    } else {
      nextStatus = s.status;
    }
    const transitionedRunningToIdle =
      prev.status === "running" &&
      nextStatus === "idle" &&
      !s.archived &&
      !aborting;
    if (transitionedRunningToIdle) {
      bumpDiffRevision(state, nodeId, s.cwd || prev.cwd);
    }
    const nextUnread = s.archived
      ? false
      : transitionedRunningToIdle && s.id !== state.activeSessionId
        ? true
        : prev.unread;
    const queuedCount =
      state.queuedMessagesBySession?.[s.id]?.length ??
      s.queuedCount ??
      prev.queuedCount;
    const nextQueuePaused =
      s.queuePaused !== undefined
        ? s.queuePaused
        : s.queuedCount !== undefined
          ? false
          : prev.queuePaused;
    const nextQueuePausedReason =
      nextQueuePaused === true
        ? (s.queuePausedReason ?? prev.queuePausedReason)
        : undefined;
    const nextTitle =
      s.title === DEFAULT_SESSION_TITLE &&
      prev.title &&
      prev.title !== DEFAULT_SESSION_TITLE
        ? prev.title
        : s.title;
    const baselineBranch =
      prev.baselineBranch ??
      (!wt.isWorktree && wt.effectiveBranch ? wt.effectiveBranch : undefined);
    const nextUpdatedAtMs =
      transitionedRunningToIdle &&
      (s.updatedAtMs === undefined || s.updatedAtMs === prev.updatedAtMs)
        ? now
        : (s.updatedAtMs ?? prev.updatedAtMs);
    const nextUpdatedLabel =
      transitionedRunningToIdle && nextUpdatedAtMs !== undefined
        ? formatRelativeTime(nextUpdatedAtMs, now)
        : s.updatedLabel;
    const nextArchivedAtMs = s.archived
      ? (s.archivedAtMs ?? prev.archivedAtMs)
      : undefined;
    const nextEngineLabel = s.engineLabel ?? prev.engineLabel;
    const nextAgentAvailable =
      s.agentAvailable !== undefined
        ? s.agentAvailable
        : prev.agentAvailable !== undefined && nextStatus !== "running"
          ? prev.agentAvailable
          : undefined;
    const nextOrigin = s.origin ?? prev.origin;
    const nextParentSessionId = s.parentSessionId ?? prev.parentSessionId;
    const nextForkedFromSessionId =
      s.forkedFromSessionId ?? prev.forkedFromSessionId;
    const nextForkedAtSeq = s.forkedAtSeq ?? prev.forkedAtSeq;
    const nextForkedAtCursorId = s.forkedAtCursorId ?? prev.forkedAtCursorId;
    const nextLatestCursorId = s.latestCursorId ?? prev.latestCursorId;
    const nextSubagentMode = s.subagentMode ?? prev.subagentMode;
    const nextSubagentSource = s.subagentSource ?? prev.subagentSource;
    const nextSubagentLabel = s.subagentLabel ?? prev.subagentLabel;
    const nextSubagentName = s.subagentName ?? prev.subagentName;
    const nextSubagentCanCancel =
      s.subagentCanCancel ?? prev.subagentCanCancel;
    const nextSubagentTiming = s.subagentTiming ?? prev.subagentTiming;
    const preservedPrevChildren = prev.subagentChildren?.filter((child) =>
      incomingIds.has(child.id),
    );
    const nextSubagentChildren =
      s.subagentChildren ??
      (preservedPrevChildren && preservedPrevChildren.length > 0
        ? preservedPrevChildren
        : undefined);
    const nextTurnChanges =
      s.turnChanges && s.turnChanges.length > 0
        ? s.turnChanges
        : prev.turnChanges;
    const nextImageLimits = s.imageLimits ?? prev.imageLimits;
    const nextPlan = s.plan !== undefined ? s.plan : prev.plan;
    const nextActiveCompaction = s.archived
      ? null
      : s.activeCompaction !== undefined
        ? s.activeCompaction
        : prev.activeCompaction;
    const nextConfigOptions =
      s.configOptions !== undefined ? s.configOptions : prev.configOptions;
    const nextCapabilities =
      s.capabilities !== undefined ? s.capabilities : prev.capabilities;
    const nextAdditionalDirectories =
      s.additionalDirectories !== undefined
        ? [...s.additionalDirectories]
        : prev.additionalDirectories;
    const nextMcpServerNames =
      s.mcpServerNames !== undefined
        ? [...s.mcpServerNames]
        : prev.mcpServerNames;
    const nextArtifacts =
      s.artifacts !== undefined
        ? s.artifacts.map((a) => ({ ...a }))
        : prev.artifacts;
    const nextArtifactCount =
      s.artifactCount !== undefined
        ? s.artifactCount
        : s.artifacts !== undefined
          ? s.artifacts.length
          : prev.artifactCount;
    const nextHasUnreadArtifacts = s.archived
      ? false
      : (s.hasUnreadArtifacts ?? prev.hasUnreadArtifacts);
    const nextRoleId = s.roleId ?? prev.roleId;
    const nextRoleName = s.roleName ?? prev.roleName;
    const nextOnAsk = s.onAsk ?? prev.onAsk;
    const nextWorkId = s.workId ?? prev.workId;
    const nextWorkContextMeta =
      s.workContextMeta !== undefined
        ? {
            ...s.workContextMeta,
            sections: [...s.workContextMeta.sections],
          }
        : prev.workContextMeta;
    const nextDelegationDepth = s.delegationDepth ?? prev.delegationDepth;
    const nextSessionGrants =
      s.sessionGrants !== undefined
        ? s.sessionGrants.map((g) => ({ ...g }))
        : prev.sessionGrants;
    const nextProvider = s.provider ?? prev.provider;
    const nextModel = s.model ?? prev.model;
    const modelChanged =
      (s.provider !== undefined &&
        prev.provider !== undefined &&
        s.provider !== prev.provider) ||
      (s.model !== undefined &&
        prev.model !== undefined &&
        s.model !== prev.model);
    const nextModelEntry = nextModel
      ? (state.modelCatalogByNode[nodeId] ?? []).find(
          (m) =>
            m.id === nextModel &&
            (!nextProvider || m.provider === nextProvider),
        )
      : undefined;
    const nextEffort =
      s.effort !== undefined
        ? s.effort
        : modelChanged || nextModelEntry?.reasoning.kind === "none"
          ? undefined
          : prev.effort;
    const nextHostState =
      nextStatus === "archived"
        ? ("archived" as const)
        : nextStatus === "approval"
          ? ("approval" as const)
          : nextStatus === "question"
            ? ("question" as const)
            : nextStatus === "running"
              ? ("running" as const)
              : s.hostState === "error"
                ? ("error" as const)
                : s.hostState === "idle"
                  ? ("idle" as const)
                  : (prev.hostState ?? ("idle" as const));
    const nextLastTurnError =
      nextHostState === "running"
        ? undefined
        : s.lastTurnError !== undefined
          ? s.lastTurnError
          : nextHostState === "error"
            ? prev.lastTurnError
            : undefined;
    return {
      ...s,
      project: wt.project,
      title: nextTitle,
      unread: nextUnread,
      status: nextStatus,
      hostState: nextHostState,
      ...(nextLastTurnError !== undefined
        ? { lastTurnError: nextLastTurnError }
        : { lastTurnError: undefined }),
      updatedLabel: nextUpdatedLabel,
      branch: wt.effectiveBranch,
      ...(wt.isWorktree !== undefined ? { isWorktree: wt.isWorktree } : {}),
      ...(wt.isManagedWorktree !== undefined
        ? { isManagedWorktree: wt.isManagedWorktree }
        : {}),
      ...(wt.repoRoot ? { repoRoot: wt.repoRoot } : {}),
      ...(wt.mainRepoRoot ? { mainRepoRoot: wt.mainRepoRoot } : {}),
      ...(baselineBranch ? { baselineBranch } : {}),
      ...(prev.branchDrift !== undefined
        ? { branchDrift: prev.branchDrift }
        : {}),
      ...(nextUpdatedAtMs !== undefined ? { updatedAtMs: nextUpdatedAtMs } : {}),
      ...(s.lastSeq !== undefined || prev.lastSeq !== undefined
        ? { lastSeq: s.lastSeq ?? prev.lastSeq }
        : {}),
      ...(s.asOfSeq !== undefined || prev.asOfSeq !== undefined
        ? { asOfSeq: s.asOfSeq ?? prev.asOfSeq }
        : {}),
      ...(nextArchivedAtMs !== undefined
        ? { archivedAtMs: nextArchivedAtMs }
        : {}),
      ...(wt.cwdExists !== undefined ? { cwdExists: wt.cwdExists } : {}),
      ...(nextEngineLabel !== undefined ? { engineLabel: nextEngineLabel } : {}),
      ...(nextAgentAvailable !== undefined
        ? { agentAvailable: nextAgentAvailable }
        : {}),
      ...(nextOrigin !== undefined ? { origin: nextOrigin } : {}),
      ...(nextParentSessionId !== undefined
        ? { parentSessionId: nextParentSessionId }
        : {}),
      ...(nextForkedFromSessionId !== undefined
        ? { forkedFromSessionId: nextForkedFromSessionId }
        : {}),
      ...(nextForkedAtSeq !== undefined
        ? { forkedAtSeq: nextForkedAtSeq }
        : {}),
      ...(nextForkedAtCursorId !== undefined
        ? { forkedAtCursorId: nextForkedAtCursorId }
        : {}),
      ...(nextLatestCursorId !== undefined
        ? { latestCursorId: nextLatestCursorId }
        : {}),
      ...(nextSubagentMode !== undefined
        ? { subagentMode: nextSubagentMode }
        : {}),
      ...(nextSubagentSource !== undefined
        ? { subagentSource: nextSubagentSource }
        : {}),
      ...(nextSubagentLabel !== undefined
        ? { subagentLabel: nextSubagentLabel }
        : {}),
      ...(nextSubagentName !== undefined
        ? { subagentName: nextSubagentName }
        : {}),
      ...(nextSubagentCanCancel !== undefined
        ? { subagentCanCancel: nextSubagentCanCancel }
        : {}),
      ...(nextSubagentTiming !== undefined
        ? { subagentTiming: nextSubagentTiming }
        : {}),
      ...(nextSubagentChildren !== undefined
        ? { subagentChildren: nextSubagentChildren }
        : {}),
      ...(nextTurnChanges !== undefined ? { turnChanges: nextTurnChanges } : {}),
      ...(queuedCount !== undefined ? { queuedCount } : {}),
      ...(nextQueuePaused !== undefined ? { queuePaused: nextQueuePaused } : {}),
      ...(nextQueuePausedReason !== undefined
        ? { queuePausedReason: nextQueuePausedReason }
        : {}),
      ...(nextImageLimits !== undefined ? { imageLimits: nextImageLimits } : {}),
      ...(nextPlan !== undefined ? { plan: nextPlan } : {}),
      ...(nextActiveCompaction !== undefined
        ? { activeCompaction: nextActiveCompaction }
        : {}),
      ...(nextConfigOptions !== undefined
        ? { configOptions: nextConfigOptions }
        : {}),
      ...(nextCapabilities !== undefined
        ? { capabilities: { ...nextCapabilities } }
        : {}),
      ...(nextAdditionalDirectories !== undefined
        ? { additionalDirectories: [...nextAdditionalDirectories] }
        : {}),
      ...(nextMcpServerNames !== undefined
        ? { mcpServerNames: [...nextMcpServerNames] }
        : {}),
      ...(nextArtifacts !== undefined
        ? { artifacts: nextArtifacts.map((a) => ({ ...a })) }
        : {}),
      ...(nextArtifactCount !== undefined
        ? { artifactCount: nextArtifactCount }
        : {}),
      ...(nextHasUnreadArtifacts !== undefined
        ? { hasUnreadArtifacts: nextHasUnreadArtifacts }
        : {}),
      provider: nextProvider,
      model: nextModel,
      effort: nextEffort,
      permissionPreset: s.permissionPreset ?? prev.permissionPreset,
      ...(nextRoleId !== undefined ? { roleId: nextRoleId } : {}),
      ...(nextRoleName !== undefined ? { roleName: nextRoleName } : {}),
      ...(nextOnAsk !== undefined ? { onAsk: nextOnAsk } : {}),
      ...(nextWorkId !== undefined ? { workId: nextWorkId } : {}),
      ...(nextWorkContextMeta !== undefined
        ? {
            workContextMeta: {
              ...nextWorkContextMeta,
              sections: [...nextWorkContextMeta.sections],
            },
          }
        : {}),
      ...(nextDelegationDepth !== undefined
        ? { delegationDepth: nextDelegationDepth }
        : {}),
      ...(nextSessionGrants !== undefined
        ? { sessionGrants: nextSessionGrants.map((g) => ({ ...g })) }
        : {}),
      telemetry: mergeSessionTelemetry(prev.telemetry, s.telemetry, {
        hostName: s.telemetry.hostName || prev.telemetry.hostName,
        branch: wt.effectiveBranch || prev.telemetry.branch,
        mcpConnected:
          s.telemetry.mcpConnected > 0
            ? s.telemetry.mcpConnected
            : prev.telemetry.mcpConnected,
        backgroundJobs:
          nextStatus === "running"
            ? Math.max(
                s.telemetry.backgroundJobs,
                prev.telemetry.backgroundJobs,
              )
            : s.telemetry.backgroundJobs,
      }),
    };
  });
  const others = existing.filter((s) => s.hostId !== nodeId);
  return [...others, ...mergedIncoming];
}

function mergeNodeModelCatalog(
  existing: readonly ModelCatalogEntry[] | undefined,
  opts: {
    readonly nativeEntries?: readonly ModelCatalogEntry[];
    readonly externalEntries?: readonly ModelCatalogEntry[];
  },
): ModelCatalogEntry[] {
  const prev = existing ?? [];
  const nativePart =
    opts.nativeEntries !== undefined
      ? [...opts.nativeEntries]
      : prev.filter((m) => !m.provider.startsWith("acp:"));
  const externalPart =
    opts.externalEntries !== undefined
      ? [...opts.externalEntries]
      : prev.filter((m) => m.provider.startsWith("acp:"));
  return [...nativePart, ...externalPart];
}

async function applyAcpEnginesAndQuotas(
  api: ElectronDesktopApi,
  state: DesktopSnapshot,
  nodeId: string,
  acpEnginesRes: Awaited<ReturnType<typeof safeInvoke>>,
): Promise<ModelCatalogEntry[]> {
  const acpData =
    acpEnginesRes?.ok &&
    typeof acpEnginesRes.data === "object" &&
    acpEnginesRes.data !== null
      ? (acpEnginesRes.data as Record<string, unknown>)
      : null;
  const acpEngines = Array.isArray(acpData?.engines)
    ? (acpData.engines as ExternalEngineInfo[])
    : [];
  if (acpEnginesRes?.ok && Array.isArray(acpData?.engines)) {
    if (!state.externalEnginesByNode) state.externalEnginesByNode = {};
    state.externalEnginesByNode[nodeId] = acpEngines;
  }

  const derivedQuotas = acpEngines
    .map((engine) => convertExternalEngineToProviderQuota(engine))
    .filter((q): q is NonNullable<typeof q> => q !== undefined);
  const enabledReadyEngines = acpEngines.filter(
    (engine) => engine.enabled && engine.status === "ready",
  );
  const acpAlreadyHydratedQuotas =
    derivedQuotas.length > 0 &&
    enabledReadyEngines.every((engine) => Boolean(engine.quota));

  if (acpAlreadyHydratedQuotas) {
    replaceNodeQuotas(state, nodeId, derivedQuotas, { pruneMissing: false });
  } else {
    const runtimeQuotasRes = await safeInvoke(() =>
      api.runtime?.quotas?.({ nodeId }),
    );
    if (
      runtimeQuotasRes?.ok &&
      Array.isArray(runtimeQuotasRes.data?.quotas)
    ) {
      replaceNodeQuotas(state, nodeId, runtimeQuotasRes.data.quotas, {
        pruneMissing: true,
      });
    } else if (derivedQuotas.length > 0) {
      replaceNodeQuotas(state, nodeId, derivedQuotas, { pruneMissing: false });
    }
  }
  const nodeSessions = state.sessions.filter((s) => s.hostId === nodeId);
  return buildExternalModelEntries(acpEngines, nodeSessions);
}

export async function hydrateNodeModelsAndSettings(
  api: ElectronDesktopApi,
  state: DesktopSnapshot,
  nodeId: string,
): Promise<void> {
  const [
    modelsRes,
    cfgProvRes,
    settingsRes,
    acpEnginesRes,
    rolesRes,
    defaultModelRes,
  ] = await Promise.all([
    safeInvoke(() => api.models?.list({ nodeId })),
    safeInvoke(() => api.models?.listConfigurable({ nodeId })),
    safeInvoke(() => api.settings?.describe({ nodeId })),
    safeInvoke(() => api.acp?.enginesList({ nodeId, probe: false })),
    typeof api.runtime?.rolesList === "function"
      ? safeInvoke(() => api.runtime?.rolesList?.({ nodeId }))
      : Promise.resolve(undefined),
    typeof api.runtime?.getDefaultModel === "function"
      ? safeInvoke(() => api.runtime?.getDefaultModel?.({ nodeId }))
      : Promise.resolve(undefined),
  ]);
  if (defaultModelRes?.ok && defaultModelRes.data !== undefined) {
    if (!state.defaultModelByNode) state.defaultModelByNode = {};
    if (!state.defaultModelSupportedByNode) state.defaultModelSupportedByNode = {};
    state.defaultModelByNode[nodeId] = defaultModelRes.data.defaultModel ?? null;
    state.defaultModelSupportedByNode[nodeId] =
      defaultModelRes.data.supported !== false;
  }
  const routableProviders = new Set<string>();
  let failuresByProvider: Record<string, string> = {};
  const externalModelEntries = await applyAcpEnginesAndQuotas(
    api,
    state,
    nodeId,
    acpEnginesRes,
  );
  const hydratedCatalog: HostMcpCatalogResponse | undefined =
    state.mcpCatalogByNode?.[nodeId];
  if (hydratedCatalog && state.externalEnginesByNode?.[nodeId]) {
    state.externalEnginesByNode[nodeId] = state.externalEnginesByNode[
      nodeId
    ]!.map((engine) => {
      const budgetState =
        hydratedCatalog.engines[`acp:${engine.id}`] ??
        hydratedCatalog.engines[engine.id];
      if (!budgetState) return engine;
      return {
        ...engine,
        ...(budgetState.maxMcpSchemaBytes !== undefined
          ? { maxMcpSchemaBytes: budgetState.maxMcpSchemaBytes }
          : {}),
        defaultMcpServerNames: [...budgetState.defaultServerNames],
      };
    });
  }
  const hydration = ensureHostHydration(state, nodeId);

  if (modelsRes?.ok && modelsRes.data !== undefined) {
    const rawCatalog = modelsRes.data as Record<string, unknown>;
    if (
      typeof rawCatalog === "object" &&
      rawCatalog !== null &&
      Array.isArray(rawCatalog.routableProviders)
    ) {
      for (const p of rawCatalog.routableProviders)
        if (typeof p === "string") routableProviders.add(p);
    }
    const {
      entries,
      defaultSelection,
      failuresByProvider: failures,
    } = normalizeModelCatalog(modelsRes.data);
    failuresByProvider = failures;
    state.modelCatalogByNode[nodeId] = mergeNodeModelCatalog(
      state.modelCatalogByNode[nodeId],
      {
        nativeEntries: entries,
        externalEntries: externalModelEntries,
      },
    );
    hydration.modelsLoaded = true;
    if (
      defaultSelection &&
      entries.some((e) => e.configured) &&
      !state.activeProvider
    ) {
      state.activeProvider = defaultSelection.provider;
    } else if (!state.activeProvider && externalModelEntries.length > 0) {
      state.activeProvider = externalModelEntries[0]?.provider;
    }
  } else if (externalModelEntries.length > 0) {
    state.modelCatalogByNode[nodeId] = mergeNodeModelCatalog(
      state.modelCatalogByNode[nodeId],
      { externalEntries: externalModelEntries },
    );
    hydration.modelsLoaded = true;
    if (!state.activeProvider)
      state.activeProvider = externalModelEntries[0]?.provider;
  }
  // Publish roles only after the external (ACP) model catalog is merged so an
  // immediate New Session / Work dispatch resolves role presets with ACP models.
  if (rolesRes?.ok && Array.isArray(rolesRes.data?.roles)) {
    if (!state.rolesByNode) state.rolesByNode = {};
    state.rolesByNode[nodeId] = [...rolesRes.data.roles];
  }
  syncDraftSessionWithRolePreset(state, nodeId);
  if (settingsRes?.ok && settingsRes.data !== undefined) {
    state.settingsByNode[nodeId] = normalizeSettingsDescribe(settingsRes.data);
  }
  if (cfgProvRes?.ok && cfgProvRes.data !== undefined) {
    const refs = extractCredentialRefs(cfgProvRes.data, settingsRes?.data);
    const credRes =
      refs.length > 0
        ? await safeInvoke(() => api.credentials?.describe({ nodeId, refs }))
        : undefined;
    state.providersByNode[nodeId] = normalizeConfigurableProviders(
      cfgProvRes.data,
      settingsRes?.data,
      credRes?.ok ? credRes.data : undefined,
      routableProviders,
      failuresByProvider,
    );
  }
}

function shouldSurfaceError(
  res: { ok: boolean; code?: string } | undefined,
): boolean {
  return Boolean(
    res &&
    !res.ok &&
    res.code !== "UNSUPPORTED_METHOD" &&
    res.code !== "NOT_CONNECTED",
  );
}

function mapHostSummaryStateToDesktopStatus(
  state: HostSessionSummary["state"],
  hasPendingPerms: boolean,
  archived: boolean,
  hasPendingQuestions = false,
): SessionStatus {
  if (archived || state === "archived") return "archived";
  if (hasPendingPerms) return "approval";
  if (hasPendingQuestions) return "question";
  if (state === "error") return "idle";
  return state;
}

function narrowSummarySubagentMode(
  raw: HostSessionSummary["subagentMode"],
): SessionItem["subagentMode"] {
  if (raw === "one-shot" || raw === "continuable" || raw === "unknown") {
    return raw;
  }
  return undefined;
}

export function normalizeHostSessionSummaries(
  summaries: readonly HostSessionSummary[],
  host: HostNode,
  ws: NormalizedWorkspaceData,
  state: DesktopSnapshot,
  nowMs = Date.now(),
  fetchStartedAtMs?: number,
): SessionItem[] {
  const entries: Array<{
    item: SessionItem;
    explicitTitle: string | undefined;
    ownSubagentLabel: string | undefined;
    hasMatchedWorkspace: boolean;
    isAcp: boolean;
  }> = [];

  for (const summary of summaries) {
    const id = summary.sessionId?.trim();
    if (!id) continue;
    const isAcp = summary.protocol !== "dsh";
    const driverId = summary.engineId.replace(/^acp:/u, "").trim() || "acp";
    const origin: SessionItem["origin"] =
      summary.origin === "subagent"
        ? "subagent"
        : summary.origin === "sidecar" ||
            (!summary.parentSessionId &&
              isInternalMetisSidecarCwd(summary.cwd))
          ? "sidecar"
          : undefined;
    const subagentMode =
      narrowSummarySubagentMode(summary.subagentMode) ??
      (isAcp && origin === "subagent" ? "one-shot" : undefined);
    const subagentSource = parseHostSessionSubagentSource(
      summary.subagentSource,
    );
    const subagentLabel = summary.subagentLabel?.trim() || undefined;
    const subagentName = summary.subagentName?.trim() || undefined;
    const subagentCanCancel =
      typeof summary.subagentCanCancel === "boolean"
        ? summary.subagentCanCancel
        : undefined;
    const subagentTiming = summary.subagentTiming
      ? {
          settledMs: summary.subagentTiming.settledMs,
          ...(summary.subagentTiming.active
            ? {
                active: {
                  since: summary.subagentTiming.active.since,
                  through: summary.subagentTiming.active.through,
                },
              }
            : {}),
          ...(summary.subagentTiming.lastTurnCompleted !== undefined
            ? { lastTurnCompleted: summary.subagentTiming.lastTurnCompleted }
            : {}),
        }
      : undefined;
    const subagentChildren =
      summary.subagentChildren && summary.subagentChildren.length > 0
        ? summary.subagentChildren.map((child) => ({
            id: child.id,
            mode: child.mode,
            ...(child.createdAt !== undefined
              ? { createdAt: child.createdAt }
              : {}),
            ...(child.label ? { label: child.label } : {}),
            ...(child.name ? { name: child.name } : {}),
          }))
        : undefined;

    const rawCwd = summary.cwd?.trim() ?? "";
    const matchedWs =
      ws.bySessionId.get(id) ??
      (summary.workspaceId
        ? ws.entries.find((e) => e.id === summary.workspaceId)
        : undefined) ??
      (rawCwd
        ? (ws.byPath.get(rawCwd) ??
          ws.entries.find((e) => sameWorkspacePath(e.path, rawCwd)))
        : undefined);
    const effectiveCwd = rawCwd || matchedWs?.path || "";
    const matchedHostWs = effectiveCwd
      ? host.workspaceEntries?.find((e) => sameWorkspacePath(e.cwd, effectiveCwd))
      : undefined;
    const hasMatchedWorkspace = Boolean(matchedWs || matchedHostWs);

    const isWorktree =
      summary.isWorktree === true || matchedHostWs?.isWorktree === true
        ? true
        : undefined;
    const rawMainRepoRoot = summary.mainRepoRoot?.trim() || undefined;
    const mainRepoRoot = isWorktree
      ? resolveMainRepoRootFromGit(
          {
            cwd: effectiveCwd,
            isWorktree: true,
            mainRepoRoot: rawMainRepoRoot,
          },
          matchedHostWs?.mainRepoRoot,
        )
      : rawMainRepoRoot;
    const repoRoot = isWorktree ? mainRepoRoot : rawMainRepoRoot;
    const isManagedWorktree = isWorktree
      ? matchedHostWs?.isManagedWorktree ||
        isLikelyManagedWorktreePath(effectiveCwd) ||
        undefined
      : undefined;
    const mainHostWs =
      isWorktree && mainRepoRoot
        ? (host.workspaceEntries?.find(
            (e) => !e.isWorktree && sameWorkspacePath(e.cwd, mainRepoRoot),
          ) ??
          host.workspaceEntries?.find((e) =>
            sameWorkspacePath(e.cwd, mainRepoRoot),
          ))
        : undefined;
    const mainRawWs =
      isWorktree && mainRepoRoot
        ? ws.entries.find((e) => sameWorkspacePath(e.path, mainRepoRoot))
        : undefined;
    const project =
      isWorktree && mainRepoRoot
        ? mainHostWs?.project ||
          mainRawWs?.title ||
          pathBaseName(mainRepoRoot) ||
          matchedWs?.title ||
          pathBaseName(effectiveCwd) ||
          effectiveCwd ||
          (isAcp ? "workspace" : host.name)
        : isAcp
          ? (!matchedHostWs?.isWorktree && matchedHostWs?.project) ||
            matchedWs?.title ||
            pathBaseName(effectiveCwd) ||
            effectiveCwd ||
            "workspace"
          : (matchedWs?.title ??
            (effectiveCwd ? pathBaseName(effectiveCwd) || effectiveCwd : host.name));

    const archived =
      summary.archived === true ||
      summary.state === "archived" ||
      ws.archivedIds.has(id);
    const archivedAtMs =
      archived &&
      typeof summary.archivedAtMs === "number" &&
      Number.isFinite(summary.archivedAtMs)
        ? summary.archivedAtMs
        : undefined;
    const pinned = summary.pinned === true || ws.pinnedIds.has(id);
    const cwdExists =
      typeof summary.cwdExists === "boolean"
        ? summary.cwdExists
        : matchedHostWs?.pathExists;
    const updatedAtMs = summary.lastActivityMs ?? summary.createdAtMs;
    const branch = summary.branch?.trim() ?? "";

    const pendingPerms = summary.pendingPermissions ?? [];
    const pendingQuestions = summary.pendingQuestions;
    const hasPendingQuestions = Boolean(
      pendingQuestions && pendingQuestions.length > 0,
    );
    const hostState = archived
      ? ("archived" as const)
      : pendingPerms.length > 0
        ? ("approval" as const)
        : hasPendingQuestions
          ? ("question" as const)
          : summary.state;
    const status = mapHostSummaryStateToDesktopStatus(
      summary.state,
      pendingPerms.length > 0,
      archived,
      hasPendingQuestions,
    );

    const normalizedConfigOptions = normalizeAcpConfigOptions(
      summary.configOptions,
    );
    const normalizedPlan = normalizeAcpPlanSnapshot(summary.plan);
    const configMeta = extractConfigModelAndEffort(
      normalizedConfigOptions ?? summary.configOptions,
    );
    const provider =
      summary.provider?.trim() || (isAcp ? summary.engineId : undefined);
    const model = configMeta.model ?? summary.model?.trim() ?? undefined;
    const effort = configMeta.effort ?? summary.effort?.trim() ?? undefined;
    const permissionPreset =
      normalizePermissionMode(summary.permissionMode) ??
      mapAcpConfigOptionsToMode(summary.configOptions);
    const engineLabel = isAcp
      ? summary.engineDisplayName?.trim() || driverId
      : undefined;

    const explicitTitle = summary.title?.trim() || undefined;
    const title =
      origin === "subagent"
        ? explicitTitle ||
          subagentLabel ||
          subagentName ||
          (isAcp ? "Subagent" : DEFAULT_SESSION_TITLE)
        : (explicitTitle ??
          (isAcp ? `${driverId} 会话` : DEFAULT_SESSION_TITLE));

    const telemetry: SessionTelemetry = {
      hostName: host.name,
      branch,
      mcpConnected: 0,
      backgroundJobs: status === "running" ? 1 : 0,
      tokPerSec: 0,
      cacheHitPct: 0,
      contextPct: 0,
      contextTokens: "",
    };
    applyHostTelemetryToTelemetry(telemetry, summary.lastTelemetry);
    applyHostUsageToTelemetry(telemetry, summary.usage);

    if (Array.isArray(summary.availableCommands)) {
      if (!state.commandsBySessionKey) state.commandsBySessionKey = {};
      const prevCmds = state.commandsBySessionKey[id];
      if (
        !prevCmds ||
        slashCommandsSignature(prevCmds) !==
          slashCommandsSignature(summary.availableCommands)
      ) {
        state.commandsBySessionKey[id] = [...summary.availableCommands];
      }
    }

    if (!archived && pendingPerms.length > 0) {
      const first = pendingPerms[0]!;
      const existing = state.pendingApprovalsBySession[id];
      if (!existing || existing.id !== first.requestId) {
        const isStrict = first.strict === true;
        state.pendingApprovalsBySession[id] = {
          id: first.requestId,
          sessionId: id,
          hostName: host.name,
          cwd: effectiveCwd,
          toolName: first.toolName || first.title || "工具调用",
          command:
            first.command ?? first.title ?? first.toolName ?? "请求执行操作",
          riskLevel: isStrict ? "destructive" : "write",
          reason: first.reason ?? first.title ?? "外部引擎请求权限确认",
          ...(isStrict ? { strict: true } : {}),
          ...(first.capability ? { capability: first.capability } : {}),
          ...(first.diffPreview ? { diffPreview: first.diffPreview } : {}),
        };
      }
    } else if (archived) {
      if (state.pendingApprovalsBySession) {
        delete state.pendingApprovalsBySession[id];
      }
      if (state.pendingQuestionsBySession) {
        delete state.pendingQuestionsBySession[id];
      }
    } else if (summary.state === "idle" || summary.state === "error") {
      // Only prune approvals/questions captured strictly before this HTTP fetch started
      // so an in-flight WS approval/question cannot be wiped by a slower HTTP response.
      const existingApproval = state.pendingApprovalsBySession?.[id];
      if (
        existingApproval &&
        (fetchStartedAtMs === undefined ||
          existingApproval.receivedAtMs === undefined ||
          existingApproval.receivedAtMs < fetchStartedAtMs)
      ) {
        delete state.pendingApprovalsBySession[id];
      }
      const existingQuestion = state.pendingQuestionsBySession?.[id];
      if (
        existingQuestion &&
        (fetchStartedAtMs === undefined ||
          existingQuestion.receivedAtMs === undefined ||
          existingQuestion.receivedAtMs < fetchStartedAtMs)
      ) {
        delete state.pendingQuestionsBySession[id];
      }
    }

    if (!archived && pendingQuestions !== undefined) {
      const firstQuestion =
        pendingQuestions.length > 0
          ? normalizeAcpPendingElicitation(pendingQuestions[0], id)
          : null;
      if (firstQuestion) {
        const prevQ = state.pendingQuestionsBySession[id];
        const prevComparable = prevQ
          ? { ...prevQ, receivedAtMs: undefined }
          : null;
        if (JSON.stringify(prevComparable) !== JSON.stringify(firstQuestion)) {
          state.pendingQuestionsBySession[id] = {
            ...firstQuestion,
            ...(prevQ?.receivedAtMs !== undefined
              ? { receivedAtMs: prevQ.receivedAtMs }
              : {}),
          };
        }
      } else {
        const prevQ = state.pendingQuestionsBySession[id];
        if (
          prevQ &&
          (prevQ.source === "acp" ||
            prevQ.mode === "form" ||
            prevQ.mode === "url") &&
          (fetchStartedAtMs === undefined ||
            prevQ.receivedAtMs === undefined ||
            prevQ.receivedAtMs < fetchStartedAtMs)
        ) {
          delete state.pendingQuestionsBySession[id];
        }
      }
    }

    const workspaceId = summary.workspaceId ?? matchedWs?.id;
    const item: SessionItem = {
      id,
      title,
      hostId: host.id,
      hostName: host.name,
      isRemote: !host.isLocal,
      project,
      ...(workspaceId ? { workspaceId } : {}),
      cwd: effectiveCwd,
      branch,
      ...(isWorktree !== undefined ? { isWorktree } : {}),
      ...(isManagedWorktree !== undefined ? { isManagedWorktree } : {}),
      ...(repoRoot ? { repoRoot } : {}),
      ...(mainRepoRoot ? { mainRepoRoot } : {}),
      ...(!isWorktree && branch ? { baselineBranch: branch } : {}),
      status,
      hostState,
      unread: false,
      pinned,
      archived,
      updatedLabel: formatRelativeTime(
        isAcp ? (updatedAtMs ?? nowMs) : updatedAtMs,
        nowMs,
      ),
      ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
      ...(typeof summary.lastSeq === "number" && Number.isFinite(summary.lastSeq)
        ? { lastSeq: summary.lastSeq }
        : {}),
      ...(typeof summary.asOfSeq === "number" && Number.isFinite(summary.asOfSeq)
        ? { asOfSeq: summary.asOfSeq }
        : {}),
      ...(archivedAtMs !== undefined ? { archivedAtMs } : {}),
      ...(cwdExists !== undefined ? { cwdExists } : {}),
      ...(engineLabel ? { engineLabel } : {}),
      ...(summary.parentSessionId
        ? { parentSessionId: summary.parentSessionId }
        : {}),
      ...(summary.forkedFromSessionId
        ? { forkedFromSessionId: summary.forkedFromSessionId }
        : {}),
      ...(typeof summary.forkedAtSeq === "number" &&
      Number.isFinite(summary.forkedAtSeq)
        ? { forkedAtSeq: summary.forkedAtSeq }
        : {}),
      ...(summary.forkedAtCursorId
        ? { forkedAtCursorId: summary.forkedAtCursorId }
        : {}),
      ...(summary.latestCursorId
        ? { latestCursorId: summary.latestCursorId }
        : {}),
      ...(origin ? { origin } : {}),
      ...(subagentMode ? { subagentMode } : {}),
      ...(subagentSource ? { subagentSource } : {}),
      ...(subagentLabel ? { subagentLabel } : {}),
      ...(subagentName ? { subagentName } : {}),
      ...(subagentCanCancel !== undefined ? { subagentCanCancel } : {}),
      ...(subagentTiming ? { subagentTiming } : {}),
      ...(subagentChildren ? { subagentChildren } : {}),
      ...(summary.agentPreset ? { agentPreset: summary.agentPreset } : {}),
      ...(permissionPreset ? { permissionPreset } : {}),
      ...(summary.roleId ? { roleId: summary.roleId } : {}),
      ...(summary.roleName ? { roleName: summary.roleName } : {}),
      ...(summary.onAsk ? { onAsk: summary.onAsk } : {}),
      ...(summary.workId ? { workId: summary.workId as SessionItem["workId"] } : {}),
      ...(summary.workContextMeta
        ? {
            workContextMeta: {
              ...summary.workContextMeta,
              sections: [...summary.workContextMeta.sections],
            },
          }
        : {}),
      ...(summary.delegationDepth !== undefined
        ? { delegationDepth: summary.delegationDepth }
        : {}),
      ...(summary.sessionGrants !== undefined
        ? { sessionGrants: summary.sessionGrants.map((g) => ({ ...g })) }
        : {}),
      ...(summary.agentAvailable !== undefined
        ? { agentAvailable: summary.agentAvailable }
        : {}),
      ...(summary.blank !== undefined ? { blank: summary.blank } : {}),
      ...(summary.queuedCount !== undefined
        ? { queuedCount: summary.queuedCount }
        : {}),
      ...(summary.queuePaused !== undefined
        ? { queuePaused: summary.queuePaused }
        : {}),
      ...(summary.queuePausedReason !== undefined
        ? { queuePausedReason: summary.queuePausedReason }
        : {}),
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(normalizedPlan !== undefined ? { plan: normalizedPlan } : {}),
      ...(normalizedConfigOptions && normalizedConfigOptions.length > 0
        ? { configOptions: normalizedConfigOptions }
        : {}),
      ...(summary.capabilities
        ? { capabilities: { ...summary.capabilities } }
        : {}),
      ...(summary.additionalDirectories && summary.additionalDirectories.length > 0
        ? { additionalDirectories: [...summary.additionalDirectories] }
        : {}),
      ...(summary.mcpServerNames && summary.mcpServerNames.length > 0
        ? { mcpServerNames: [...summary.mcpServerNames] }
        : {}),
      ...(summary.artifacts !== undefined
        ? { artifacts: summary.artifacts.map((a) => ({ ...a })) }
        : {}),
      ...(summary.artifactCount !== undefined
        ? { artifactCount: summary.artifactCount }
        : summary.artifacts !== undefined
          ? { artifactCount: summary.artifacts.length }
          : {}),
      telemetry,
    };

    entries.push({
      item,
      explicitTitle,
      ownSubagentLabel: subagentLabel,
      hasMatchedWorkspace,
      isAcp,
    });
  }

  // Second pass: cross-reference parent subagentChildren catalog, title fallback, and workspace inheritance.
  const metaById = new Map(entries.map((e) => [e.item.id, e]));
  const catalogByChildId = new Map<
    string,
    {
      parentId: string;
      entry: NonNullable<SessionItem["subagentChildren"]>[number];
    }
  >();
  for (const { item } of entries) {
    if (!item.subagentChildren) continue;
    for (const child of item.subagentChildren) {
      catalogByChildId.set(child.id, { parentId: item.id, entry: child });
    }
  }

  for (const entry of entries) {
    const { item } = entry;
    if (item.origin !== "subagent") continue;

    const cat = catalogByChildId.get(item.id);
    if (!item.parentSessionId && cat?.parentId) {
      item.parentSessionId = cat.parentId;
    }
    if (cat) {
      if (cat.entry.name && !item.subagentName) {
        item.subagentName = cat.entry.name;
      }
      if (cat.entry.label && !item.subagentLabel) {
        item.subagentLabel = cat.entry.label;
      }
      if (
        !item.subagentMode &&
        cat.entry.mode &&
        cat.entry.mode !== "external"
      ) {
        item.subagentMode = cat.entry.mode;
      }
    }

    item.title =
      entry.explicitTitle ||
      entry.ownSubagentLabel ||
      cat?.entry.label ||
      cat?.entry.name ||
      item.subagentName ||
      (entry.isAcp ? "Subagent" : DEFAULT_SESSION_TITLE);

    if (!entry.hasMatchedWorkspace && item.parentSessionId) {
      let ancestorId: string | undefined = item.parentSessionId;
      const visited = new Set<string>([item.id]);
      let resolvedAncestor: SessionItem | undefined;
      while (ancestorId && !visited.has(ancestorId)) {
        visited.add(ancestorId);
        const ancMeta = metaById.get(ancestorId);
        if (!ancMeta) break;
        resolvedAncestor = ancMeta.item;
        if (ancMeta.hasMatchedWorkspace) break;
        ancestorId = ancMeta.item.parentSessionId;
      }
      if (resolvedAncestor) {
        if (resolvedAncestor.project) item.project = resolvedAncestor.project;
        if (resolvedAncestor.cwd) item.cwd = resolvedAncestor.cwd;
        if (!item.workspaceId && resolvedAncestor.workspaceId) {
          item.workspaceId = resolvedAncestor.workspaceId;
        }
      }
    }
  }

  const items = entries.map((e) => e.item);
  propagateArchivedToDescendants(items);
  return items;
}

/**
 * Apply an authoritative unified `HostSessionSummary[]` snapshot for a single host
 * into `state`, shared identically by Tier-1 hydration and the live session catalog
 * long-poll supervisor so unread badges, approval/question pruning, and deletion
 * cleanup semantics remain 100% consistent.
 */
export function applyAuthoritativeHostSessions(
  state: DesktopSnapshot,
  nodeId: string,
  rawSessions: readonly HostSessionSummary[],
  wsData: NormalizedWorkspaceData,
  fetchStartedAtMs: number,
  opts?: HydrateNodeOptions,
): boolean {
  const liveHost = state.hosts.find((h) => h.id === nodeId);
  if (
    !liveHost ||
    liveHost.status !== "online" ||
    liveHost.lifecycle === "hidden"
  ) {
    return false;
  }

  const nowMs = opts?.now ? opts.now() : Date.now();
  const prevNodeSessionIds = state.sessions
    .filter((s) => s.hostId === nodeId)
    .map((s) => s.id);
  const rawIncoming = normalizeHostSessionSummaries(
    rawSessions,
    liveHost,
    wsData,
    state,
    nowMs,
    fetchStartedAtMs,
  );
  // Defense-in-depth: never admit transient Sidecar Ask sessions, internal control-dir
  // top-level sessions, or sessions currently inside the 5-second undoable delete window.
  const pendingDeleteSet = new Set(state.pendingDeleteSessionIds ?? []);
  const incoming = rawIncoming.filter(
    (s) =>
      !pendingDeleteSet.has(s.id) &&
      s.origin !== "sidecar" &&
      !isInternalMetisSidecarCwd(s.cwd) &&
      (s.origin === "subagent" || !isInternalMetisControlCwd(s.cwd)),
  );
  const incomingIdSet = new Set(incoming.map((s) => s.id));
  opts?.onAuthoritativeSessionIds?.(incomingIdSet);
  if (opts?.shouldPreserveSession) {
    for (const prev of state.sessions) {
      if (prev.hostId !== nodeId || incomingIdSet.has(prev.id)) continue;
      if (opts.shouldPreserveSession(prev, fetchStartedAtMs)) {
        incoming.push(prev);
        incomingIdSet.add(prev.id);
      }
    }
  }
  state.sessions = mergeNodeSessions(
    state.sessions,
    nodeId,
    incoming,
    state,
    {
      ...opts,
      fetchStartedAtMs,
      allowApprovalPruning: true,
    },
  );
  propagateArchivedToDescendants(state.sessions);
  const presentNodeSessionIds = new Set(
    state.sessions.filter((s) => s.hostId === nodeId).map((s) => s.id),
  );
  const activeNodeSessionIds = new Set(
    state.sessions
      .filter((s) => s.hostId === nodeId && !s.archived)
      .map((s) => s.id),
  );
  const removedSessionIds: string[] = [];
  for (const prevId of prevNodeSessionIds) {
    if (!activeNodeSessionIds.has(prevId)) {
      delete state.pendingApprovalsBySession[prevId];
      delete state.pendingQuestionsBySession[prevId];
      if (state.queuedMessagesBySession) {
        delete state.queuedMessagesBySession[prevId];
      }
    }
    if (!presentNodeSessionIds.has(prevId)) {
      removedSessionIds.push(prevId);
      delete state.messagesBySession[prevId];
      if (state.historyStatusBySession) {
        delete state.historyStatusBySession[prevId];
      }
      if (state.commandsBySessionKey) {
        delete state.commandsBySessionKey[prevId];
      }
      clearSessionErrorsOnState(state, prevId, { includeAction: true });
    }
  }
  if (removedSessionIds.length > 0) {
    opts?.onSessionsRemoved?.(nodeId, removedSessionIds);
  }
  const activeMcp = (state.mcpServersByNode[nodeId] ?? []).filter(
    (m) => m.status === "connected",
  ).length;
  for (const s of state.sessions) {
    if (s.hostId === nodeId) s.telemetry.mcpConnected = activeMcp;
  }
  ensureHostHydration(state, nodeId).sessionsLoaded = true;
  return true;
}

/**
 * Tier 1 (Critical First-Paint): ONLY fetches `workspaces:list`, unified
 * `runtime:sessions` (or legacy `sessions:list`), and lightweight `models:list`.
 * Never blocks on slow ACP CLI probes, `credentials:describe`, or `settings:describe`.
 */
export async function hydrateNodeTier1(
  api: ElectronDesktopApi,
  state: DesktopSnapshot,
  nodeId: string,
  opts?: HydrateNodeOptions,
): Promise<HydrateTier1Result | undefined> {
  const host = state.hosts.find((h) => h.id === nodeId);
  if (!host || host.status !== "online" || host.lifecycle === "hidden") {
    return undefined;
  }

  const hydration = ensureHostHydration(state, nodeId);
  if (hydration.tier1 === "idle" || hydration.tier1 === "error") {
    hydration.tier1 = "loading";
  }

  const useUnifiedSessions = typeof api.runtime?.sessions === "function";
  const fetchStartedAtMs = opts?.now ? opts.now() : Date.now();
  const [wsRes, unifiedSessRes, legacySessRes, modelsRes] = await Promise.all([
    safeInvoke(() => api.workspaces?.list({ nodeId })),
    useUnifiedSessions
      ? safeInvoke(() => api.runtime?.sessions?.({ nodeId }))
      : Promise.resolve(undefined),
    useUnifiedSessions
      ? Promise.resolve(undefined)
      : safeInvoke(() => api.sessions?.list({ nodeId })),
    safeInvoke(() => api.models?.list({ nodeId })),
  ]);

  const liveHost = state.hosts.find((h) => h.id === nodeId);
  if (
    !liveHost ||
    liveHost.status !== "online" ||
    liveHost.lifecycle === "hidden"
  ) {
    return undefined;
  }

  const wsData = normalizeWorkspaces(wsRes?.ok ? wsRes.data : undefined);
  if (wsRes?.ok) {
    liveHost.projects = wsData.projects;
    (
      liveHost as { workspaceEntries?: readonly WorkspaceEntry[] }
    ).workspaceEntries = buildWorkspaceEntries(
      wsData,
      liveHost.workspaceEntries,
      liveHost.status === "online",
      { hostId: nodeId, gitStatusByCwd: state.gitStatusByCwd },
    );
    hydration.workspacesLoaded = true;
  } else if (!api.workspaces?.list) {
    hydration.workspacesLoaded = true;
  }

  const hasUnifiedSessions = Boolean(
    unifiedSessRes?.ok && Array.isArray(unifiedSessRes.data?.sessions),
  );
  const hasLegacySessions = Boolean(
    !useUnifiedSessions &&
      legacySessRes?.ok &&
      legacySessRes.data !== undefined,
  );

  const rawCatalogSeq = hasUnifiedSessions
    ? unifiedSessRes?.data?.catalogSeq
    : undefined;
  const catalogSeq =
    typeof rawCatalogSeq === "number" &&
    Number.isInteger(rawCatalogSeq) &&
    rawCatalogSeq >= 0
      ? rawCatalogSeq
      : undefined;

  let surfacedTier1Error = false;
  if (hasUnifiedSessions) {
    const shouldApplySessions =
      catalogSeq === undefined ||
      opts?.shouldApplyCatalogSeq?.(catalogSeq) !== false;
    if (shouldApplySessions) {
      applyAuthoritativeHostSessions(
        state,
        nodeId,
        unifiedSessRes!.data!.sessions,
        wsData,
        fetchStartedAtMs,
        opts,
      );
    } else {
      ensureHostHydration(state, nodeId).sessionsLoaded = true;
    }
  } else if (hasLegacySessions) {
    const prevNodeSessionIds = state.sessions
      .filter((s) => s.hostId === nodeId)
      .map((s) => s.id);
    const rawIncoming = normalizeSessions(legacySessRes!.data, liveHost, wsData);
    // Defense-in-depth: never admit transient Sidecar Ask sessions, internal control-dir
    // top-level sessions, or sessions currently inside the 5-second undoable delete window.
    const pendingDeleteSet = new Set(state.pendingDeleteSessionIds ?? []);
    const incoming = rawIncoming.filter(
      (s) =>
        !pendingDeleteSet.has(s.id) &&
        s.origin !== "sidecar" &&
        !isInternalMetisSidecarCwd(s.cwd) &&
        (s.origin === "subagent" || !isInternalMetisControlCwd(s.cwd)),
    );
    const incomingIdSet = new Set(incoming.map((s) => s.id));
    opts?.onAuthoritativeSessionIds?.(incomingIdSet);
    if (opts?.shouldPreserveSession) {
      for (const prev of state.sessions) {
        if (prev.hostId !== nodeId || incomingIdSet.has(prev.id)) continue;
        if (opts.shouldPreserveSession(prev, fetchStartedAtMs)) {
          incoming.push(prev);
          incomingIdSet.add(prev.id);
        }
      }
    }
    state.sessions = mergeNodeSessions(
      state.sessions,
      nodeId,
      incoming,
      state,
      {
        ...opts,
        fetchStartedAtMs,
        allowApprovalPruning: false,
      },
    );
    propagateArchivedToDescendants(state.sessions);
    const presentNodeSessionIds = new Set(
      state.sessions.filter((s) => s.hostId === nodeId).map((s) => s.id),
    );
    const activeNodeSessionIds = new Set(
      state.sessions
        .filter((s) => s.hostId === nodeId && !s.archived)
        .map((s) => s.id),
    );
    const removedSessionIds: string[] = [];
    for (const prevId of prevNodeSessionIds) {
      if (!activeNodeSessionIds.has(prevId)) {
        delete state.pendingApprovalsBySession[prevId];
        delete state.pendingQuestionsBySession[prevId];
        if (state.queuedMessagesBySession) {
          delete state.queuedMessagesBySession[prevId];
        }
      }
      if (!presentNodeSessionIds.has(prevId)) {
        removedSessionIds.push(prevId);
        delete state.messagesBySession[prevId];
        if (state.historyStatusBySession) {
          delete state.historyStatusBySession[prevId];
        }
        if (state.commandsBySessionKey) {
          delete state.commandsBySessionKey[prevId];
        }
        clearSessionErrorsOnState(state, prevId, { includeAction: true });
      }
    }
    if (removedSessionIds.length > 0) {
      opts?.onSessionsRemoved?.(nodeId, removedSessionIds);
    }
    const activeMcp = (state.mcpServersByNode[nodeId] ?? []).filter(
      (m) => m.status === "connected",
    ).length;
    for (const s of state.sessions) {
      if (s.hostId === nodeId) s.telemetry.mcpConnected = activeMcp;
    }
    hydration.sessionsLoaded = true;
  } else {
    const primaryRes = useUnifiedSessions ? unifiedSessRes : legacySessRes;
    if (!primaryRes) {
      hydration.sessionsLoaded = true;
    } else if (shouldSurfaceError(primaryRes)) {
      surfacedTier1Error = true;
      recordScopedErrorOnState(state, {
        id: `host:tier1:${nodeId}`,
        scope: "host",
        hostId: nodeId,
        code: primaryRes.code,
        rawError: primaryRes.error ?? primaryRes.code,
        message: primaryRes?.error
          ? formatUserError(primaryRes.error)
          : `加载节点 ${host.name} 会话列表失败`,
      });
    }
  }

  const routableProviders = new Set<string>();
  let failuresByProvider: Record<string, string> = {};
  if (modelsRes?.ok && modelsRes.data !== undefined) {
    const rawCatalog = modelsRes.data as Record<string, unknown>;
    if (
      typeof rawCatalog === "object" &&
      rawCatalog !== null &&
      Array.isArray(rawCatalog.routableProviders)
    ) {
      for (const p of rawCatalog.routableProviders) {
        if (typeof p === "string") routableProviders.add(p);
      }
    }
    const {
      entries,
      defaultSelection,
      failuresByProvider: failures,
    } = normalizeModelCatalog(modelsRes.data);
    failuresByProvider = failures;
    const existingExternal = buildExternalModelEntries(
      state.externalEnginesByNode?.[nodeId] ?? [],
      state.sessions.filter((s) => s.hostId === nodeId),
    );
    state.modelCatalogByNode[nodeId] = mergeNodeModelCatalog(
      state.modelCatalogByNode[nodeId],
      {
        nativeEntries: entries,
        ...(existingExternal.length > 0
          ? { externalEntries: existingExternal }
          : {}),
      },
    );
    hydration.modelsLoaded = true;
    if (
      defaultSelection &&
      entries.some((e) => e.configured) &&
      !state.activeProvider
    ) {
      state.activeProvider = defaultSelection.provider;
    } else if (!state.activeProvider && existingExternal.length > 0) {
      state.activeProvider = existingExternal[0]?.provider;
    }
    syncDraftSessionWithRolePreset(state, nodeId);
  } else if (!api.models?.list) {
    hydration.modelsLoaded = true;
  }

  hydration.tier1 =
    hydration.workspacesLoaded ||
    hydration.sessionsLoaded ||
    hydration.modelsLoaded
      ? "ready"
      : "error";

  if (hydration.tier1 === "ready" && !surfacedTier1Error) {
    clearHostErrorsOnState(state, nodeId);
  }

  return {
    wsData,
    routableProviders,
    failuresByProvider,
    ...(catalogSeq !== undefined ? { catalogSeq } : {}),
  };
}

/**
 * Tier 2 (Background Non-Blocking): fetches `mcp:status`, `models:listConfigurable`
 * -> `credentials:describe`, `settings:describe`, `acp:enginesList` (`probe: false`),
 * and deduplicated `runtime:quotas`. Never calls both `runtime:engines` and
 * `acp:enginesList` on the same node.
 */
export async function hydrateNodeTier2(
  api: ElectronDesktopApi,
  state: DesktopSnapshot,
  nodeId: string,
  tier1Ctx?: Pick<HydrateTier1Result, "routableProviders" | "failuresByProvider">,
): Promise<boolean> {
  const host = state.hosts.find((h) => h.id === nodeId);
  if (!host || host.status !== "online" || host.lifecycle === "hidden") {
    return false;
  }

  const hydration = ensureHostHydration(state, nodeId);
  if (hydration.tier2 === "idle" || hydration.tier2 === "error") {
    hydration.tier2 = "loading";
  }

  const hasAcpEnginesList = typeof api.acp?.enginesList === "function";
  const [
    mcpRes,
    cfgProvRes,
    settingsRes,
    acpEnginesRes,
    runtimeEnginesRes,
    mcpCatalogRes,
    rolesRes,
    defaultModelRes,
  ] = await Promise.all([
    safeInvoke(() => api.mcp?.status({ nodeId })),
    safeInvoke(() => api.models?.listConfigurable({ nodeId })),
    safeInvoke(() => api.settings?.describe({ nodeId })),
    hasAcpEnginesList
      ? safeInvoke(() => api.acp?.enginesList({ nodeId, probe: false }))
      : Promise.resolve(undefined),
    !hasAcpEnginesList && typeof api.runtime?.engines === "function"
      ? safeInvoke(() => api.runtime?.engines({ nodeId }))
      : Promise.resolve(undefined),
    typeof api.runtime?.mcpCatalog === "function"
      ? safeInvoke(() => api.runtime?.mcpCatalog?.({ nodeId }))
      : Promise.resolve(undefined),
    typeof api.runtime?.rolesList === "function"
      ? safeInvoke(() => api.runtime?.rolesList?.({ nodeId }))
      : Promise.resolve(undefined),
    typeof api.runtime?.getDefaultModel === "function"
      ? safeInvoke(() => api.runtime?.getDefaultModel?.({ nodeId }))
      : Promise.resolve(undefined),
  ]);

  if (defaultModelRes?.ok && defaultModelRes.data !== undefined) {
    if (!state.defaultModelByNode) state.defaultModelByNode = {};
    if (!state.defaultModelSupportedByNode) state.defaultModelSupportedByNode = {};
    state.defaultModelByNode[nodeId] = defaultModelRes.data.defaultModel ?? null;
    state.defaultModelSupportedByNode[nodeId] =
      defaultModelRes.data.supported !== false;
  }

  if (mcpCatalogRes?.ok && mcpCatalogRes.data) {
    if (!state.mcpCatalogByNode) state.mcpCatalogByNode = {};
    state.mcpCatalogByNode[nodeId] = mcpCatalogRes.data;
  }

  if (
    runtimeEnginesRes?.ok &&
    Array.isArray(runtimeEnginesRes.data?.engines)
  ) {
    if (!state.runtimeEnginesByNode) state.runtimeEnginesByNode = {};
    state.runtimeEnginesByNode[nodeId] = [...runtimeEnginesRes.data.engines];
  }

  if (mcpRes?.ok && mcpRes.data !== undefined) {
    const servers = normalizeMcpStatus(mcpRes.data);
    state.mcpServersByNode[nodeId] = servers;
    const activeMcp = servers.filter((m) => m.status === "connected").length;
    for (const s of state.sessions) {
      if (s.hostId === nodeId) s.telemetry.mcpConnected = activeMcp;
    }
  }

  const externalModelEntries = await applyAcpEnginesAndQuotas(
    api,
    state,
    nodeId,
    acpEnginesRes,
  );
  const hydratedCatalog: HostMcpCatalogResponse | undefined =
    state.mcpCatalogByNode?.[nodeId];
  if (hydratedCatalog && state.externalEnginesByNode?.[nodeId]) {
    state.externalEnginesByNode[nodeId] = state.externalEnginesByNode[
      nodeId
    ]!.map((engine) => {
      const budgetState =
        hydratedCatalog.engines[`acp:${engine.id}`] ??
        hydratedCatalog.engines[engine.id];
      if (!budgetState) return engine;
      return {
        ...engine,
        ...(budgetState.maxMcpSchemaBytes !== undefined
          ? { maxMcpSchemaBytes: budgetState.maxMcpSchemaBytes }
          : {}),
        defaultMcpServerNames: [...budgetState.defaultServerNames],
      };
    });
  }
  if (acpEnginesRes?.ok) {
    state.modelCatalogByNode[nodeId] = mergeNodeModelCatalog(
      state.modelCatalogByNode[nodeId],
      { externalEntries: externalModelEntries },
    );
    if (!state.activeProvider && externalModelEntries.length > 0) {
      state.activeProvider = externalModelEntries[0]?.provider;
    }
  }
  if (rolesRes?.ok && Array.isArray(rolesRes.data?.roles)) {
    if (!state.rolesByNode) state.rolesByNode = {};
    state.rolesByNode[nodeId] = [...rolesRes.data.roles];
  }
  syncDraftSessionWithRolePreset(state, nodeId);

  if (settingsRes?.ok && settingsRes.data !== undefined) {
    state.settingsByNode[nodeId] = normalizeSettingsDescribe(settingsRes.data);
  }

  if (cfgProvRes?.ok && cfgProvRes.data !== undefined) {
    const refs = extractCredentialRefs(cfgProvRes.data, settingsRes?.data);
    const credRes =
      refs.length > 0
        ? await safeInvoke(() => api.credentials?.describe({ nodeId, refs }))
        : undefined;
    state.providersByNode[nodeId] = normalizeConfigurableProviders(
      cfgProvRes.data,
      settingsRes?.data,
      credRes?.ok ? credRes.data : undefined,
      tier1Ctx?.routableProviders,
      tier1Ctx?.failuresByProvider,
    );
  }

  const liveHost = state.hosts.find((h) => h.id === nodeId);
  if (
    !liveHost ||
    liveHost.status !== "online" ||
    liveHost.lifecycle === "hidden"
  ) {
    hydration.tier2 = "idle";
    return false;
  }

  const attemptedCount = [
    mcpRes,
    cfgProvRes,
    settingsRes,
    acpEnginesRes,
    runtimeEnginesRes,
    rolesRes,
  ].filter((r) => r !== undefined).length;
  const succeededCount = [
    mcpRes,
    cfgProvRes,
    settingsRes,
    acpEnginesRes,
    runtimeEnginesRes,
    rolesRes,
  ].filter((r) => r?.ok).length;

  if (attemptedCount > 0 && succeededCount === 0) {
    hydration.tier2 = "error";
    return false;
  }

  hydration.tier2 = "ready";
  return true;
}

export async function hydrateNodeData(
  api: ElectronDesktopApi,
  state: DesktopSnapshot,
  nodeId: string,
  opts?: HydrateNodeOptions,
): Promise<NormalizedWorkspaceData | undefined> {
  const tier1 = await hydrateNodeTier1(api, state, nodeId, opts);
  if (!tier1) return undefined;
  await hydrateNodeTier2(api, state, nodeId, tier1);
  return tier1.wsData;
}
