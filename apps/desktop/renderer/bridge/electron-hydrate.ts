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
  isAcpSessionId,
  normalizeAcpPendingElicitation,
  normalizeAcpSessionSummary,
} from "./electron-acp";
import {
  normalizeAcpAvailableCommands,
  slashCommandsSignature,
} from "./slash-commands";
import {
  safeInvoke,
  type ElectronDesktopApi,
  type ElectronPublicConfig,
} from "./electron-ipc-types";
import { formatUserError } from "./error-messages";
import {
  isLikelyManagedWorktreePath,
  pathBaseName,
  resolveMainRepoRootFromGit,
  sameWorkspacePath,
  workspaceGitKey,
} from "./path-utils";
import {
  convertExternalEngineToProviderQuota,
  replaceNodeQuotas,
} from "./quota-store";
import { propagateArchivedToDescendants } from "./session-tree";
import type {
  DesktopSnapshot,
  ExternalEngineInfo,
  SessionItem,
  WorkspaceEntry,
} from "./types";

export interface HydrateNodeOptions {
  readonly abortingSessions?: Map<string, number>;
  readonly optimisticRunningUntil?: Map<string, number>;
  readonly now?: () => number;
}

export function buildInitialLiveSnapshot(): DesktopSnapshot {
  return {
    fixture: "normal",
    isLiveMode: true,
    zoomFactor: 1,
    themePreference: "system",
    defaultDensity: "standard",
    hiddenHostIds: [],
    effortByModel: {},
    modelCatalogByNode: {},
    providersByNode: {},
    mcpServersByNode: {},
    externalEnginesByNode: {},
    quotaByNodeSource: {},
    activeProvider: undefined,
    commandsBySessionKey: {},
    runtimeEnginesByNode: {},
    lastError: null,
    sessionErrorsBySession: {},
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
    } else if (aborting) {
      nextStatus = "idle";
    } else if (
      (prev.status === "approval" &&
        Boolean(state.pendingApprovalsBySession[s.id])) ||
      (prev.status === "question" &&
        Boolean(state.pendingQuestionsBySession[s.id]))
    ) {
      nextStatus = prev.status;
    } else if (
      prev.status === "running" &&
      s.status === "idle" &&
      optimisticRunning
    ) {
      nextStatus = "running";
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
      state.queuedMessagesBySession?.[s.id]?.length ?? prev.queuedCount;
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
    const nextSubagentMode = s.subagentMode ?? prev.subagentMode;
    const nextSubagentLabel = s.subagentLabel ?? prev.subagentLabel;
    const nextSubagentName = s.subagentName ?? prev.subagentName;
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
    const nextActiveCompaction =
      s.activeCompaction !== undefined
        ? s.activeCompaction
        : prev.activeCompaction;
    const nextConfigOptions =
      s.configOptions !== undefined ? s.configOptions : prev.configOptions;
    return {
      ...s,
      project: wt.project,
      title: nextTitle,
      unread: nextUnread,
      status: nextStatus,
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
      ...(nextSubagentMode !== undefined
        ? { subagentMode: nextSubagentMode }
        : {}),
      ...(nextSubagentLabel !== undefined
        ? { subagentLabel: nextSubagentLabel }
        : {}),
      ...(nextSubagentName !== undefined
        ? { subagentName: nextSubagentName }
        : {}),
      ...(nextSubagentTiming !== undefined
        ? { subagentTiming: nextSubagentTiming }
        : {}),
      ...(nextSubagentChildren !== undefined
        ? { subagentChildren: nextSubagentChildren }
        : {}),
      ...(nextTurnChanges !== undefined ? { turnChanges: nextTurnChanges } : {}),
      ...(queuedCount !== undefined ? { queuedCount } : {}),
      ...(nextImageLimits !== undefined ? { imageLimits: nextImageLimits } : {}),
      ...(nextPlan !== undefined ? { plan: nextPlan } : {}),
      ...(nextActiveCompaction !== undefined
        ? { activeCompaction: nextActiveCompaction }
        : {}),
      ...(nextConfigOptions !== undefined
        ? { configOptions: nextConfigOptions }
        : {}),
      provider: s.provider ?? prev.provider,
      model: s.model ?? prev.model,
      effort: s.effort ?? prev.effort,
      permissionPreset: s.permissionPreset ?? prev.permissionPreset,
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

export async function hydrateNodeModelsAndSettings(
  api: ElectronDesktopApi,
  state: DesktopSnapshot,
  nodeId: string,
): Promise<void> {
  const [modelsRes, cfgProvRes, settingsRes, acpEnginesRes, runtimeQuotasRes] =
    await Promise.all([
      safeInvoke(() => api.models?.list({ nodeId })),
      safeInvoke(() => api.models?.listConfigurable({ nodeId })),
      safeInvoke(() => api.settings?.describe({ nodeId })),
      safeInvoke(() => api.acp?.enginesList({ nodeId, probe: false })),
      safeInvoke(() => api.runtime?.quotas?.({ nodeId })),
    ]);
  const routableProviders = new Set<string>();
  let failuresByProvider: Record<string, string> = {};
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
  if (
    runtimeQuotasRes?.ok &&
    Array.isArray(runtimeQuotasRes.data?.quotas)
  ) {
    replaceNodeQuotas(state, nodeId, runtimeQuotasRes.data.quotas, {
      pruneMissing: true,
    });
  } else if (acpEngines.length > 0) {
    const derived = acpEngines
      .map((engine) => convertExternalEngineToProviderQuota(engine))
      .filter((q): q is NonNullable<typeof q> => q !== undefined);
    if (derived.length > 0) {
      replaceNodeQuotas(state, nodeId, derived, { pruneMissing: false });
    }
  }
  const nodeSessions = state.sessions.filter((s) => s.hostId === nodeId);
  const externalModelEntries = buildExternalModelEntries(
    acpEngines,
    nodeSessions,
  );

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
    const mergedEntries = [...entries, ...externalModelEntries];
    state.modelCatalogByNode[nodeId] = mergedEntries;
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
    state.modelCatalogByNode[nodeId] = externalModelEntries;
    if (!state.activeProvider)
      state.activeProvider = externalModelEntries[0]?.provider;
  }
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

export async function hydrateNodeData(
  api: ElectronDesktopApi,
  state: DesktopSnapshot,
  nodeId: string,
  opts?: HydrateNodeOptions,
): Promise<NormalizedWorkspaceData | undefined> {
  const host = state.hosts.find((h) => h.id === nodeId);
  if (!host || host.status !== "online" || host.lifecycle === "hidden")
    return undefined;

  const [wsRes, sessRes, mcpRes, acpSessRes, runtimeEnginesRes] =
    await Promise.all([
      safeInvoke(() => api.workspaces?.list({ nodeId })),
      safeInvoke(() => api.sessions?.list({ nodeId })),
      safeInvoke(() => api.mcp?.status({ nodeId })),
      safeInvoke(() => api.acp?.sessionsList({ nodeId })),
      safeInvoke(() => api.runtime?.engines({ nodeId })),
      hydrateNodeModelsAndSettings(api, state, nodeId),
    ]);

  if (
    runtimeEnginesRes?.ok &&
    Array.isArray(runtimeEnginesRes.data?.engines)
  ) {
    if (!state.runtimeEnginesByNode) state.runtimeEnginesByNode = {};
    state.runtimeEnginesByNode[nodeId] = [...runtimeEnginesRes.data.engines];
  }

  const wsData = normalizeWorkspaces(wsRes?.ok ? wsRes.data : undefined);
  if (wsRes?.ok) {
    host.projects = wsData.projects;
    (
      host as { workspaceEntries?: readonly WorkspaceEntry[] }
    ).workspaceEntries = buildWorkspaceEntries(
      wsData,
      host.workspaceEntries,
      host.status === "online",
      { hostId: nodeId, gitStatusByCwd: state.gitStatusByCwd },
    );
  }

  const acpSessRaw =
    acpSessRes?.ok &&
    typeof acpSessRes.data === "object" &&
    acpSessRes.data !== null
      ? (acpSessRes.data as Record<string, unknown>).sessions
      : undefined;
  const acpSessions: SessionItem[] = Array.isArray(acpSessRaw)
    ? acpSessRaw
        .map((raw) => {
          const normalized = normalizeAcpSessionSummary(raw, host);
          if (normalized && typeof raw === "object" && raw !== null) {
            const rawRec = raw as Record<string, unknown>;
            if (Array.isArray(rawRec.availableCommands)) {
              const cmds = normalizeAcpAvailableCommands(
                rawRec.availableCommands,
              );
              if (!state.commandsBySessionKey) state.commandsBySessionKey = {};
              const prev = state.commandsBySessionKey[normalized.id];
              if (
                !prev ||
                slashCommandsSignature(prev) !== slashCommandsSignature(cmds)
              ) {
                state.commandsBySessionKey[normalized.id] = cmds;
              }
            }
            const rawPending = Array.isArray(rawRec.pendingElicitations)
              ? rawRec.pendingElicitations
              : Array.isArray(rawRec.pendingQuestions)
                ? rawRec.pendingQuestions
                : null;
            if (rawPending && !normalized.archived) {
              const first =
                rawPending.length > 0
                  ? normalizeAcpPendingElicitation(rawPending[0], normalized.id)
                  : null;
              if (first) {
                const prevQ = state.pendingQuestionsBySession[normalized.id];
                if (JSON.stringify(prevQ ?? null) !== JSON.stringify(first)) {
                  state.pendingQuestionsBySession[normalized.id] = first;
                }
              } else {
                const prevQ = state.pendingQuestionsBySession[normalized.id];
                if (
                  prevQ &&
                  (prevQ.source === "acp" ||
                    prevQ.mode === "form" ||
                    prevQ.mode === "url")
                ) {
                  delete state.pendingQuestionsBySession[normalized.id];
                }
              }
            }
          }
          return normalized;
        })
        .filter((s): s is SessionItem => s !== null)
    : state.sessions.filter((s) => s.hostId === nodeId && isAcpSessionId(s.id));

  if (sessRes?.ok && sessRes.data !== undefined) {
    const prevNodeSessionIds = state.sessions
      .filter((s) => s.hostId === nodeId)
      .map((s) => s.id);
    const normalized = normalizeSessions(sessRes.data, host, wsData);
    state.sessions = mergeNodeSessions(
      state.sessions,
      nodeId,
      [...acpSessions, ...normalized],
      state,
      opts,
    );
    propagateArchivedToDescendants(state.sessions);
    const activeNodeSessionIds = new Set(
      state.sessions
        .filter((s) => s.hostId === nodeId && !s.archived)
        .map((s) => s.id),
    );
    for (const prevId of prevNodeSessionIds) {
      if (!activeNodeSessionIds.has(prevId)) {
        delete state.pendingApprovalsBySession[prevId];
        delete state.pendingQuestionsBySession[prevId];
        if (state.queuedMessagesBySession) {
          delete state.queuedMessagesBySession[prevId];
        }
      }
    }
    const activeMcp = (state.mcpServersByNode[nodeId] ?? []).filter(
      (m) => m.status === "connected",
    ).length;
    for (const s of state.sessions) {
      if (s.hostId === nodeId) s.telemetry.mcpConnected = activeMcp;
    }
  } else if (acpSessions.length > 0) {
    state.sessions = mergeNodeSessions(
      state.sessions,
      nodeId,
      acpSessions,
      state,
      opts,
    );
    propagateArchivedToDescendants(state.sessions);
  } else if (shouldSurfaceError(sessRes)) {
    state.lastError = sessRes?.error
      ? formatUserError(sessRes.error)
      : `加载节点 ${host.name} 会话列表失败`;
  }

  if (mcpRes?.ok && mcpRes.data !== undefined) {
    const servers = normalizeMcpStatus(mcpRes.data);
    state.mcpServersByNode[nodeId] = servers;
    const activeMcp = servers.filter((m) => m.status === "connected").length;
    for (const s of state.sessions) {
      if (s.hostId === nodeId) s.telemetry.mcpConnected = activeMcp;
    }
  }
  return wsData;
}
