import {
  sanitizeExternalElicitationUrl,
  type HostSessionSummary,
} from "@metis/protocol/runtime";
import {
  normalizeChatHistory,
  normalizeHostNodes,
} from "./dsh-event-normalizers";
import {
  clearSessionUnreadOnSelect,
  stripOfflineWorkspacePathStatus,
  type NormalizedWorkspaceData,
} from "./dsh-normalizers";
import { mergeFallbackTelemetry } from "./dsh-telemetry";
import { createElectronExtraActions } from "./electron-actions";
import { createElectronFastModelActions } from "./electron-provider-actions";
import {
  buildAcpElicitationChoiceContent,
  createAcpSessionPoller,
  isAcpProvider,
  isAcpSessionId,
  normalizeAcpConfigOptions,
} from "./electron-acp";
import {
  applyPublicConfig,
  buildInitialLiveSnapshot,
  ensureHostHydration,
  hydrateNodeModelsAndSettings,
  hydrateNodeTier1,
  hydrateNodeTier2,
  normalizeHostSessionSummaries,
  type HydrateNodeOptions,
} from "./electron-hydrate";
import {
  createHostSubscriptionSupervisor,
  type HostSubscriptionSupervisor,
} from "./host-subscription-supervisor";
import {
  mapApprovalDecision,
  safeInvoke,
  type CoordinatorSnapshot,
  type ElectronDesktopApi,
  type ElectronIpcResult,
  type SubagentSessionRef,
} from "./electron-ipc-types";
import { createElectronSessionActions } from "./electron-session-actions";
import { createElectronWorkActions } from "./electron-work-actions";
import { syncDraftSessionWithRolePreset } from "./role-preset-utils";
import {
  buildSessionHistoryCacheEntry,
  createElectronSessionHistoryCache,
  createNoopSessionHistoryCache,
  isCacheWatermarkFresh,
  shouldInvalidateCachedHistory,
  type SessionHistoryCacheAdapter,
  type SessionHistoryCacheEntry,
} from "./session-history-cache";
import {
  createSessionPrefetchScheduler,
} from "./session-prefetch-scheduler";
import {
  createDefaultSessionRuntimeRegistry,
} from "./session-runtime";
import {
  applyElectronStreamBatch,
  mergeSnapshotMessages,
} from "./electron-stream";
import { formatUserError } from "./error-messages";
import { buildSafeImageDataUrl } from "./media-attachments";
import { isOptimisticUserMessage } from "./optimistic-matching";
import {
  isInternalMetisSidecarCwd,
  sameWorkspacePath,
} from "./path-utils";
import {
  effectiveDraftCwd,
  FALLBACK_METIS_PLATFORM_COMMANDS,
  isOptimisticCommandReceipt,
  slashCommandCacheKeyForSession,
  slashCommandsSignature,
} from "./slash-commands";
import {
  attachScopedErrorStore,
  createScopedErrorStore,
  projectScopedErrorsToSnapshot,
  type ScopedErrorScope,
} from "./scoped-error-store";
import {
  cloneDesktopSnapshotShallow,
  createSnapshotCloneCache,
  markSnapshotMessagesDirty,
} from "./snapshot-clone";
import {
  findSessionHostInWorkByNode,
  formatSessionMarkdown,
  reconcileActiveSession,
  recomputeHostCounts,
  type ReconcileActiveSessionResult,
} from "./snapshot-utils";
import {
  collectSubagentDescendantIds,
  isBusySessionStatus,
} from "./session-tree";

export { cloneDesktopSnapshotShallow };
import type {
  ActiveWorkspaceContext,
  DesktopSnapshot,
  RendererBridge,
  SessionItem,
  WorkspaceEntry,
} from "./types";

export type { ElectronDesktopApi } from "./electron-ipc-types";

export interface ElectronBridgeOptions {
  readonly followSnapshotGraceMs?: number;
  readonly longPollWaitMs?: number;
  readonly activePollIntervalMs?: number;
  readonly childWakeupGraceMs?: number;
  readonly idleWatchMinIntervalMs?: number;
  readonly idleWatchFollowupDelayMs?: number;
  readonly workStreamWaitMs?: number;
  readonly workStreamCoalesceMs?: number;
  readonly workStreamMinEmptyPollMs?: number;
  readonly catalogStreamWaitMs?: number;
  readonly catalogStreamMinEmptyPollMs?: number;
  readonly isDocumentHidden?: () => boolean;
  readonly errorBackoffScheduleMs?: readonly number[];
  readonly sessionHistoryCache?: SessionHistoryCacheAdapter;
  readonly prefetch?: {
    readonly enabled?: boolean;
    readonly maxCandidatesPerHost?: number;
    readonly spacingMs?: number;
    readonly cooldownMs?: number;
    readonly maxDshMessages?: number;
    readonly schedule?: (fn: () => void, delayMs: number) => unknown;
    readonly cancel?: (handle: unknown) => void;
  };
  readonly now?: () => number;
}

const DEFAULT_FOLLOW_SNAPSHOT_GRACE_MS = 4_000;
const MAX_CONCURRENT_SUBAGENT_POLLS = 8;
const MISSING_SUBAGENT_HYDRATE_COOLDOWN_MS = 1_500;
const DELEGATION_DISCOVERY_DELAY_MS = 450;

function sessionMatchesTargetWorkspace(
  session: SessionItem,
  hostId: string,
  targetCwd: string,
): boolean {
  return (
    session.hostId === hostId &&
    Boolean(session.cwd) &&
    sameWorkspacePath(session.cwd, targetCwd)
  );
}

function sessionOrAncestorMatchesWorkspace(
  sessions: readonly SessionItem[],
  session: SessionItem,
  hostId: string,
  targetCwd: string,
): boolean {
  let cur: SessionItem | undefined = session;
  const visited = new Set<string>();
  while (cur && !visited.has(cur.id)) {
    visited.add(cur.id);
    if (sessionMatchesTargetWorkspace(cur, hostId, targetCwd)) return true;
    if (!cur.parentSessionId) break;
    cur = sessions.find((s) => s.id === cur!.parentSessionId);
  }
  return false;
}

export function createElectronBridge(
  api: ElectronDesktopApi,
  opts?: ElectronBridgeOptions,
): RendererBridge {
  const state = buildInitialLiveSnapshot();
  const listeners = new Set<(snapshot: DesktopSnapshot) => void>();
  const now = opts?.now ?? (() => Date.now());
  const errorStore = createScopedErrorStore({ now });
  attachScopedErrorStore(state, errorStore);
  const snapshotCloneCache = createSnapshotCloneCache();
  const markMessagesDirty = (sessionId?: string): void => {
    markSnapshotMessagesDirty(snapshotCloneCache, sessionId);
  };
  const workspacesByNode = new Map<string, NormalizedWorkspaceData>();
  const abortingSessions = new Map<string, number>();
  const optimisticRunningUntil = new Map<string, number>();
  const commandFetchSeq = new Map<string, number>();
  const inFlightHydrateByNode = new Map<string, Promise<void>>();
  const inFlightTier2ByNode = new Map<string, Promise<void>>();
  const snapshotGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const snapshotListeners = new Map<string, Set<() => void>>();
  const attachmentDataUrlCache = new Map<string, string>();
  const attachmentInFlight = new Map<
    string,
    Promise<{ dataUrl: string } | null>
  >();
  const backgroundHydrationInFlight = new Map<string, Promise<void>>();
  const autoPolledSubagentIds = new Set<string>();
  const lastMissingChildHydrateAtByNode = new Map<string, number>();
  const missingSubagentHydrateTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  const delegationDiscoveryTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  const pendingFollowUpHydrateByNode = new Set<string>();
  const pendingPostMutationHydrateByNode = new Set<string>();
  const MAX_KNOWN_SESSION_HOST_ENTRIES = 256;
  const knownSessionHostById = new Map<string, string>();
  const rememberKnownSessionHost = (sessionId: string, hostId: string): void => {
    if (!sessionId || !hostId) return;
    knownSessionHostById.delete(sessionId);
    if (knownSessionHostById.size >= MAX_KNOWN_SESSION_HOST_ENTRIES) {
      const oldest = knownSessionHostById.keys().next().value;
      if (oldest !== undefined) knownSessionHostById.delete(oldest);
    }
    knownSessionHostById.set(sessionId, hostId);
  };
  const eventUpsertedSessionById = new Map<
    string,
    { readonly item: SessionItem; readonly atMs: number }
  >();
  const MAX_ATTACHMENT_CACHE_ENTRIES = 64;
  const followSnapshotGraceMs =
    opts?.followSnapshotGraceMs ?? DEFAULT_FOLLOW_SNAPSHOT_GRACE_MS;
  const sessionHistoryCache: SessionHistoryCacheAdapter =
    opts?.sessionHistoryCache ??
    (api.cache
      ? createElectronSessionHistoryCache(api.cache, { now })
      : createNoopSessionHistoryCache());
  const prefetchEnabled =
    opts?.prefetch?.enabled ?? !sessionHistoryCache.isNoop;
  const cachedHydratedBySession = new Map<string, SessionHistoryCacheEntry>();
  const hasStreamChannel =
    typeof (api.stream?.onBatch ?? api.onStreamBatch) === "function";
  let followed: { nodeId: string; sessionId: string } | null = null;
  let followSeq = 0;
  let selectSeq = 0;
  let pendingMissingSelectId: string | null = null;
  let activeSelectHydrating: {
    readonly seq: number;
    readonly sessionId: string;
  } | null = null;

  const prefetchScheduler = createSessionPrefetchScheduler({
    api,
    state,
    cache: sessionHistoryCache,
    enabled: prefetchEnabled,
    now,
    ...(opts?.prefetch?.maxCandidatesPerHost !== undefined
      ? { maxCandidatesPerHost: opts.prefetch.maxCandidatesPerHost }
      : {}),
    ...(opts?.prefetch?.spacingMs !== undefined
      ? { spacingMs: opts.prefetch.spacingMs }
      : {}),
    ...(opts?.prefetch?.cooldownMs !== undefined
      ? { cooldownMs: opts.prefetch.cooldownMs }
      : {}),
    ...(opts?.prefetch?.maxDshMessages !== undefined
      ? { maxDshMessages: opts.prefetch.maxDshMessages }
      : {}),
    ...(opts?.prefetch?.schedule ? { schedule: opts.prefetch.schedule } : {}),
    ...(opts?.prefetch?.cancel ? { cancel: opts.prefetch.cancel } : {}),
  });

  const clearSnapshotGraceTimers = (sessionId?: string): void => {
    if (sessionId !== undefined) {
      const t = snapshotGraceTimers.get(sessionId);
      if (t) {
        clearTimeout(t);
        snapshotGraceTimers.delete(sessionId);
      }
      return;
    }
    for (const t of snapshotGraceTimers.values()) clearTimeout(t);
    snapshotGraceTimers.clear();
  };

  const notifySessionSnapshot = (sessionId: string): void => {
    clearSnapshotGraceTimers(sessionId);
    const set = snapshotListeners.get(sessionId);
    if (!set) return;
    snapshotListeners.delete(sessionId);
    for (const fn of set) fn();
  };

  const hasRealSessionMessages = (sessionId: string): boolean => {
    const existing = state.messagesBySession[sessionId];
    return Boolean(
      existing &&
        existing.length > 0 &&
        !existing.every(
          (m) => isOptimisticUserMessage(m) || isOptimisticCommandReceipt(m),
        ),
    );
  };

  const hydrateSessionFromCache = (
    sessionId: string,
    cached: SessionHistoryCacheEntry,
    cacheOpts?: { readonly markReady?: boolean },
  ): boolean => {
    if (!sessionId || sessionId.startsWith("draft:")) return false;
    if (hasRealSessionMessages(sessionId)) return false;
    if (cached.messages.length === 0) return false;
    const cloned = structuredClone(
      cached.messages,
    ) as DesktopSnapshot["messagesBySession"][string];
    const existing = state.messagesBySession[sessionId];
    state.messagesBySession[sessionId] =
      existing && existing.length > 0
        ? mergeSnapshotMessages(existing, cloned)
        : cloned;
    markMessagesDirty(sessionId);
    if (cacheOpts?.markReady !== false) {
      if (!state.historyStatusBySession) state.historyStatusBySession = {};
      state.historyStatusBySession[sessionId] = "ready";
    }
    cachedHydratedBySession.set(sessionId, cached);
    return true;
  };

  const persistDshSessionToCache = (
    nodeId: string,
    sessionId: string,
    asOfSeq?: number,
  ): void => {
    if (
      sessionHistoryCache.isNoop ||
      !nodeId ||
      !sessionId ||
      sessionId.startsWith("draft:") ||
      isAcpSessionId(sessionId)
    ) {
      return;
    }
    const msgs = state.messagesBySession[sessionId];
    if (!msgs) return;
    const session = state.sessions.find((s) => s.id === sessionId);
    const entry = buildSessionHistoryCacheEntry({
      hostId: nodeId,
      sessionId,
      protocol: "dsh",
      messages: msgs,
      asOfSeq: asOfSeq ?? session?.asOfSeq,
      updatedAtMs: session?.updatedAtMs,
      now,
    });
    void sessionHistoryCache.set(entry);
  };

  const markHistoryLoadingIfUnpopulated = (sessionId: string): boolean => {
    if (!sessionId || sessionId.startsWith("draft:")) return false;
    if (!state.historyStatusBySession) state.historyStatusBySession = {};
    if (
      state.historyStatusBySession[sessionId] === "ready" ||
      hasRealSessionMessages(sessionId)
    ) {
      return false;
    }
    if (state.historyStatusBySession[sessionId] === "loading") return false;
    state.historyStatusBySession[sessionId] = "loading";
    return true;
  };

  const emit = (): void => {
    recomputeHostCounts(state);
    projectScopedErrorsToSnapshot(errorStore, state);
    const copy = cloneDesktopSnapshotShallow(state, {
      cache: snapshotCloneCache,
    });
    listeners.forEach((fn) => fn(copy));
  };

  const recordError = (
    res: ElectronIpcResult | undefined,
    fallback: string,
    scopeOpts?: {
      readonly scope?: ScopedErrorScope;
      readonly hostId?: string;
      readonly sessionId?: string;
      readonly transient?: boolean;
      readonly id?: string;
    },
  ): void => {
    const raw = res?.error?.trim() || res?.code?.trim();
    const message = raw ? formatUserError(raw) : fallback;
    const scope: ScopedErrorScope =
      scopeOpts?.scope ??
      (scopeOpts?.sessionId
        ? "action"
        : scopeOpts?.hostId
          ? "host"
          : "action");
    errorStore.recordError({
      ...(scopeOpts?.id ? { id: scopeOpts.id } : {}),
      scope,
      message,
      ...(res?.code ? { code: res.code } : {}),
      ...(raw ? { rawError: raw } : {}),
      ...(scopeOpts?.hostId ? { hostId: scopeOpts.hostId } : {}),
      ...(scopeOpts?.sessionId ? { sessionId: scopeOpts.sessionId } : {}),
      ...(scopeOpts?.transient !== undefined
        ? { transient: scopeOpts.transient }
        : {}),
    });
    emit();
  };

  const isUsableHostId = (nodeId: string | undefined): nodeId is string => {
    if (!nodeId) return false;
    const host = state.hosts.find((h) => h.id === nodeId);
    return Boolean(host && host.lifecycle !== "hidden");
  };

  const resolveKnownNodeIdFor = (sessionId: string): string | undefined => {
    if (state.draftSession?.id === sessionId) {
      return state.draftSession.hostId;
    }
    const existingHostId = state.sessions.find((s) => s.id === sessionId)?.hostId;
    if (existingHostId) return existingHostId;
    const hinted = knownSessionHostById.get(sessionId);
    if (hinted) {
      if (isUsableHostId(hinted)) return hinted;
      knownSessionHostById.delete(sessionId);
    }
    const workHostId = findSessionHostInWorkByNode(state.workByNode, sessionId);
    if (isUsableHostId(workHostId)) return workHostId;
    return undefined;
  };

  const nodeIdFor = (sessionId: string): string | undefined =>
    resolveKnownNodeIdFor(sessionId) ??
    state.hosts.find((h) => h.status === "online" && h.lifecycle !== "hidden")
      ?.id;

  const upsertMissingSessionFromSummary = (
    nodeId: string,
    summary: HostSessionSummary,
  ): boolean => {
    if (
      summary.origin === "sidecar" ||
      (!summary.parentSessionId &&
        summary.origin !== "subagent" &&
        isInternalMetisSidecarCwd(summary.cwd))
    ) {
      return false;
    }
    if (
      !summary.sessionId ||
      state.sessions.some((s) => s.id === summary.sessionId)
    ) {
      return false;
    }
    const host = state.hosts.find((h) => h.id === nodeId);
    if (!host) return false;
    const wsData: NormalizedWorkspaceData = workspacesByNode.get(nodeId) ?? {
      projects: [],
      entries: [],
      bySessionId: new Map(),
      byPath: new Map(),
      archivedIds: new Set(),
      pinnedIds: new Set(),
    };
    const normalized = normalizeHostSessionSummaries(
      [summary],
      host,
      wsData,
      state,
      now(),
    );
    const item = normalized[0];
    if (!item) return false;
    state.sessions = [...state.sessions, item];
    knownSessionHostById.delete(item.id);
    eventUpsertedSessionById.set(item.id, { item, atMs: now() });
    if (pendingMissingSelectId === item.id) {
      pendingMissingSelectId = null;
      state.pendingSessionHostId = null;
    }
    if (state.activeSessionId === item.id) {
      if (item.cwd) {
        state.activeWorkspace = {
          hostId: item.hostId,
          project: item.project,
          cwd: item.cwd,
        };
      }
      void refreshCommandsForSession(item);
      if (item.hostId && item.cwd) {
        void extra.refreshWorkspaceGit(item.hostId, item.cwd, {
          mode: "head",
          sessionId: item.id,
        });
      }
    }
    return true;
  };

  const refreshCommandsForSession = async (
    target: SessionItem | null | undefined,
  ): Promise<void> => {
    if (!target) return;
    const nodeId = target.hostId;
    if (!nodeId) return;
    const host = state.hosts.find((h) => h.id === nodeId);
    if (host && host.status !== "online") return;
    const cacheKey = slashCommandCacheKeyForSession(
      target,
      state.activeProvider,
    );
    const seq = (commandFetchSeq.get(cacheKey) ?? 0) + 1;
    commandFetchSeq.set(cacheKey, seq);

    if (!api.commands?.list) {
      if (!state.commandsBySessionKey?.[cacheKey]) {
        if (!state.commandsBySessionKey) state.commandsBySessionKey = {};
        state.commandsBySessionKey[cacheKey] = [
          ...FALLBACK_METIS_PLATFORM_COMMANDS,
        ];
        emit();
      }
      return;
    }

    const isDraft = Boolean(target.isDraft || target.id.startsWith("draft:"));
    const draftProvider = target.provider ?? state.activeProvider;
    const draftCwd = effectiveDraftCwd(target);
    const req = isDraft
      ? {
          nodeId,
          ...(draftProvider ? { provider: draftProvider } : {}),
          ...(draftCwd ? { cwd: draftCwd } : {}),
        }
      : {
          nodeId,
          sessionId: target.id,
          ...(target.provider ? { provider: target.provider } : {}),
          ...(target.cwd?.trim() ? { cwd: target.cwd.trim() } : {}),
        };

    const res = await safeInvoke(() => api.commands?.list(req));
    if (commandFetchSeq.get(cacheKey) !== seq) return;

    if (res?.ok && Array.isArray(res.data?.commands)) {
      const next = res.data.commands;
      if (!state.commandsBySessionKey) state.commandsBySessionKey = {};
      const prev = state.commandsBySessionKey[cacheKey];
      if (
        !prev ||
        slashCommandsSignature(prev) !== slashCommandsSignature(next)
      ) {
        state.commandsBySessionKey[cacheKey] = [...next];
        emit();
      }
      return;
    }

    if (!state.commandsBySessionKey?.[cacheKey]) {
      if (!state.commandsBySessionKey) state.commandsBySessionKey = {};
      state.commandsBySessionKey[cacheKey] = [
        ...FALLBACK_METIS_PLATFORM_COMMANDS,
      ];
      emit();
    }
  };

  const refreshActiveCommands = (nodeId?: string): void => {
    const active =
      (state.activeSessionId
        ? state.sessions.find((s) => s.id === state.activeSessionId)
        : undefined) ?? state.draftSession;
    if (!active) return;
    if (nodeId && active.hostId !== nodeId) return;
    void refreshCommandsForSession(active);
  };

  const idleWatchFollowupDelayMs = opts?.idleWatchFollowupDelayMs ?? 50;
  const acpPoller = createAcpSessionPoller({
    api,
    state,
    emit,
    abortingSessions,
    sessionHistoryCache,
    now,
    onSessionRunning: () => {
      prefetchScheduler.preempt("session_running");
    },
    onSessionSettled: (nodeId) => {
      prefetchScheduler.scheduleHost(nodeId);
    },
    ...(opts?.longPollWaitMs !== undefined
      ? { longPollWaitMs: opts.longPollWaitMs }
      : {}),
    ...(opts?.activePollIntervalMs !== undefined
      ? { activePollIntervalMs: opts.activePollIntervalMs }
      : {}),
    ...(opts?.childWakeupGraceMs !== undefined
      ? { childWakeupGraceMs: opts.childWakeupGraceMs }
      : {}),
    ...(opts?.idleWatchMinIntervalMs !== undefined
      ? { idleWatchMinIntervalMs: opts.idleWatchMinIntervalMs }
      : {}),
    ...(opts?.idleWatchFollowupDelayMs !== undefined
      ? { idleWatchFollowupDelayMs: opts.idleWatchFollowupDelayMs }
      : {}),
    ...(opts?.isDocumentHidden !== undefined
      ? { isDocumentHidden: opts.isDocumentHidden }
      : {}),
    ...(opts?.errorBackoffScheduleMs !== undefined
      ? { errorBackoffScheduleMs: opts.errorBackoffScheduleMs }
      : {}),
    onGitRefresh: (hostId, cwd, sessionId) => {
      void extra.refreshWorkspaceGit(hostId, cwd, {
        mode: "head",
        ...(sessionId ? { sessionId } : {}),
      });
    },
    onCommandsChanged: (_nodeId, sessionId) => {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target) void refreshCommandsForSession(target);
    },
    onMessagesMutated: markMessagesDirty,
    onEventsApplied: () => {
      syncActiveSubagentPolling();
    },
    onMissingSubagentChildren: (nodeId) => {
      scheduleHydrateForMissingSubagents(nodeId);
    },
    onMissingSessionSummary: upsertMissingSessionFromSummary,
  });

  const isHostOnlineAndVisible = (nodeId: string): boolean => {
    const host = state.hosts.find((h) => h.id === nodeId);
    return !host || (host.status === "online" && host.lifecycle !== "hidden");
  };

  /**
   * Keep active descendant subagents of the currently focused session streaming
   * live via unified `runtime:sessionEvents` (`acpPoller`), and stop background
   * child pollers cleanly once a child settles or the user switches away.
   */
  const syncActiveSubagentPolling = (): void => {
    if (!api.runtime?.sessionEvents) return;
    const activeId = state.activeSessionId;
    const desiredIds = new Set<string>();
    if (activeId && !activeId.startsWith("draft:")) {
      const descendants = collectSubagentDescendantIds(state.sessions, activeId);
      const byId = new Map(state.sessions.map((s) => [s.id, s]));
      for (const childId of descendants) {
        if (desiredIds.size >= MAX_CONCURRENT_SUBAGENT_POLLS) break;
        const child = byId.get(childId);
        if (!child || child.archived) {
          continue;
        }
        if (!isBusySessionStatus(child.status)) continue;
        if (!child.hostId || !isHostOnlineAndVisible(child.hostId)) continue;
        desiredIds.add(child.id);
        if (!acpPoller.isPolling?.(child.id)) {
          const cached = sessionHistoryCache.getSync(child.hostId, child.id);
          if (cached && !acpPoller.isHydrated?.(child.id)) {
            acpPoller.seedFromCache?.(child.id, cached);
          }
          acpPoller.startPolling(child.hostId, child.id);
        }
        autoPolledSubagentIds.add(child.id);
      }
    }

    for (const sid of [...autoPolledSubagentIds]) {
      if (desiredIds.has(sid)) continue;
      if (sid === activeId) {
        // Ownership moved to the active session itself: keep ACP poller if
        // active is an ACP session, stop if active is followed over DSH WS.
        if (!isAcpSessionId(sid)) {
          acpPoller.stopPolling(sid);
        }
        autoPolledSubagentIds.delete(sid);
        continue;
      }
      acpPoller.stopPolling(sid);
      autoPolledSubagentIds.delete(sid);
    }
  };

  const WORK_BRIDGE_HINT_REFRESH_COOLDOWN_MS = 500;
  const lastWorkBridgeHintRefreshAtByNode = new Map<string, number>();
  const workBridgeHintRefreshTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  const optimisticWorkBindingsByNode = new Map<
    string,
    Map<string, { readonly workId: string; readonly recordedAt: number }>
  >();
  const deleteOptimisticWorkBinding = (
    sessionId: string,
    nodeId?: string,
  ): void => {
    if (!sessionId) return;
    if (nodeId !== undefined) {
      const nodeHints = optimisticWorkBindingsByNode.get(nodeId);
      if (!nodeHints) return;
      nodeHints.delete(sessionId);
      if (nodeHints.size === 0) optimisticWorkBindingsByNode.delete(nodeId);
      return;
    }
    for (const [nid, nodeHints] of [...optimisticWorkBindingsByNode.entries()]) {
      nodeHints.delete(sessionId);
      if (nodeHints.size === 0) optimisticWorkBindingsByNode.delete(nid);
    }
  };
  let scheduleWorkBridgeRefreshRef: ((nodeId: string) => void) | undefined;

  const clearDelegationDiscoveryTimer = (nodeId?: string): void => {
    if (nodeId !== undefined) {
      pendingFollowUpHydrateByNode.delete(nodeId);
      pendingPostMutationHydrateByNode.delete(nodeId);
      optimisticWorkBindingsByNode.delete(nodeId);
      const t = delegationDiscoveryTimers.get(nodeId);
      if (t) {
        clearTimeout(t);
        delegationDiscoveryTimers.delete(nodeId);
      }
      const trailing = missingSubagentHydrateTimers.get(nodeId);
      if (trailing) {
        clearTimeout(trailing);
        missingSubagentHydrateTimers.delete(nodeId);
      }
      const wbTimer = workBridgeHintRefreshTimers.get(nodeId);
      if (wbTimer) {
        clearTimeout(wbTimer);
        workBridgeHintRefreshTimers.delete(nodeId);
      }
      return;
    }
    pendingFollowUpHydrateByNode.clear();
    pendingPostMutationHydrateByNode.clear();
    optimisticWorkBindingsByNode.clear();
    for (const t of delegationDiscoveryTimers.values()) clearTimeout(t);
    delegationDiscoveryTimers.clear();
    for (const t of missingSubagentHydrateTimers.values()) clearTimeout(t);
    missingSubagentHydrateTimers.clear();
    for (const t of workBridgeHintRefreshTimers.values()) clearTimeout(t);
    workBridgeHintRefreshTimers.clear();
  };

  const schedulePostMutationHydrate = (nodeId: string): void => {
    if (!nodeId || !isHostOnlineAndVisible(nodeId)) return;
    const existingFlight = inFlightHydrateByNode.get(nodeId);
    if (existingFlight) {
      if (!pendingPostMutationHydrateByNode.has(nodeId)) {
        pendingPostMutationHydrateByNode.add(nodeId);
        void existingFlight.finally(() => {
          pendingPostMutationHydrateByNode.delete(nodeId);
          if (!isHostOnlineAndVisible(nodeId)) return;
          void hydrateAndSync(nodeId);
        });
      }
      return;
    }
    void hydrateAndSync(nodeId);
  };

  const triggerSubagentHydrateAndWorkBridge = (nodeId: string): void => {
    void hydrateAndSync(nodeId);
    if (state.workByNode?.[nodeId]?.status !== "unsupported") {
      scheduleWorkBridgeRefreshRef?.(nodeId);
    }
  };

  const scheduleHydrateForMissingSubagents = (nodeId: string): void => {
    if (!nodeId || !isHostOnlineAndVisible(nodeId)) return;
    const existingFlight = inFlightHydrateByNode.get(nodeId);
    if (existingFlight) {
      if (!pendingFollowUpHydrateByNode.has(nodeId)) {
        pendingFollowUpHydrateByNode.add(nodeId);
        void existingFlight.finally(() => {
          pendingFollowUpHydrateByNode.delete(nodeId);
          if (!isHostOnlineAndVisible(nodeId)) return;
          lastMissingChildHydrateAtByNode.set(nodeId, now());
          triggerSubagentHydrateAndWorkBridge(nodeId);
        });
      }
      return;
    }
    const nowMs = now();
    const last = lastMissingChildHydrateAtByNode.get(nodeId) ?? 0;
    const elapsed = nowMs - last;
    if (elapsed < MISSING_SUBAGENT_HYDRATE_COOLDOWN_MS) {
      if (!missingSubagentHydrateTimers.has(nodeId)) {
        const remainingMs = Math.max(1, MISSING_SUBAGENT_HYDRATE_COOLDOWN_MS - elapsed);
        const timer = setTimeout(() => {
          missingSubagentHydrateTimers.delete(nodeId);
          if (!isHostOnlineAndVisible(nodeId)) return;
          lastMissingChildHydrateAtByNode.set(nodeId, now());
          triggerSubagentHydrateAndWorkBridge(nodeId);
        }, remainingMs);
        if (typeof timer === "object" && timer !== null && "unref" in timer) {
          (timer as { unref?: () => void }).unref?.();
        }
        missingSubagentHydrateTimers.set(nodeId, timer);
      }
      return;
    }
    const existingTrailing = missingSubagentHydrateTimers.get(nodeId);
    if (existingTrailing) {
      clearTimeout(existingTrailing);
      missingSubagentHydrateTimers.delete(nodeId);
    }
    lastMissingChildHydrateAtByNode.set(nodeId, nowMs);
    triggerSubagentHydrateAndWorkBridge(nodeId);
  };

  const scheduleDelegationChildDiscovery = (
    nodeId: string,
    phase: "call" | "result",
    delegatedChildSessionId?: string,
  ): void => {
    if (!nodeId || !isHostOnlineAndVisible(nodeId)) return;
    if (
      delegatedChildSessionId &&
      !state.sessions.some((s) => s.id === delegatedChildSessionId)
    ) {
      scheduleHydrateForMissingSubagents(nodeId);
      return;
    }
    if (phase === "call") {
      if (delegationDiscoveryTimers.has(nodeId)) return;
      const timer = setTimeout(() => {
        delegationDiscoveryTimers.delete(nodeId);
        scheduleHydrateForMissingSubagents(nodeId);
      }, DELEGATION_DISCOVERY_DELAY_MS);
      if (typeof timer === "object" && timer !== null && "unref" in timer) {
        (timer as { unref?: () => void }).unref?.();
      }
      delegationDiscoveryTimers.set(nodeId, timer);
    }
  };
  const runtimeRegistry = createDefaultSessionRuntimeRegistry({
    api,
    acpPoller,
  });

  let hostSubscriptions: HostSubscriptionSupervisor | undefined;

  const unfollowSession = (
    nodeId: string | undefined,
    sessionId: string,
  ): void => {
    clearSnapshotGraceTimers(sessionId);
    snapshotListeners.delete(sessionId);
    const adapter = runtimeRegistry.adapterForSession(
      sessionId,
      state.sessions.find((s) => s.id === sessionId),
    );
    if (adapter.id === "acp" && acpPoller.releaseFocus) {
      acpPoller.releaseFocus(sessionId);
      return;
    }
    if (adapter.stopTracking) {
      adapter.stopTracking([sessionId]);
      return;
    }
    if (followed && followed.sessionId === sessionId) {
      const prev = followed;
      followed = null;
      void safeInvoke(() => api.sessions?.unfollow(prev));
    } else if (nodeId && followed === null) {
      void safeInvoke(() => api.sessions?.unfollow({ nodeId, sessionId }));
    }
  };

  const fetchHistoryFallback = async (
    nodeId: string,
    sessionId: string,
    subagent: SubagentSessionRef | undefined,
    expectedFollowSeq: number,
  ): Promise<void> => {
    if (!api.chat?.history) {
      if (followSeq !== expectedFollowSeq) return;
      if (!state.messagesBySession[sessionId]?.length) {
        if (!state.historyStatusBySession) state.historyStatusBySession = {};
        state.historyStatusBySession[sessionId] = "error";
        emit();
      }
      return;
    }
    const histRes = await safeInvoke(() =>
      api.chat?.history({
        nodeId,
        sessionId,
        limit: 2000,
        ...(subagent ? { subagent } : {}),
      }),
    );
    if (followSeq !== expectedFollowSeq) return;

    if (!state.historyStatusBySession) state.historyStatusBySession = {};

    if (histRes?.ok && histRes.data !== undefined) {
      errorStore.clearSessionErrors(sessionId);
      state.historyStatusBySession[sessionId] = "ready";
      const existing = state.messagesBySession[sessionId];
      const session = state.sessions.find((s) => s.id === sessionId);
      const histTelemetry = session
        ? {
            hostName: session.telemetry.hostName,
            branch: session.telemetry.branch,
            mcpConnected: 0,
            backgroundJobs: 0,
            tokPerSec: 0,
            cacheHitPct: 0,
            contextPct: 0,
            contextTokens: "",
          }
        : undefined;
      const msgs = normalizeChatHistory(histRes.data, histTelemetry);
      const rawAsOfSeq =
        typeof histRes.data === "object" &&
        histRes.data !== null &&
        !Array.isArray(histRes.data)
          ? typeof (histRes.data as Record<string, unknown>).asOfSeq === "number"
            ? ((histRes.data as Record<string, unknown>).asOfSeq as number)
            : typeof (histRes.data as Record<string, unknown>).lastSeq ===
                "number"
              ? ((histRes.data as Record<string, unknown>).lastSeq as number)
              : undefined
          : undefined;
      if (session && histTelemetry) {
        mergeFallbackTelemetry(session.telemetry, histTelemetry);
      }
      const cachedEntry =
        cachedHydratedBySession.get(sessionId) ??
        sessionHistoryCache.getSync(nodeId, sessionId);
      const cacheInvalidated = Boolean(
        cachedEntry &&
          shouldInvalidateCachedHistory({
            protocol: "dsh",
            cached: cachedEntry,
            incomingMessages: msgs,
            incomingAsOfSeq: rawAsOfSeq,
          }),
      );
      cachedHydratedBySession.delete(sessionId);
      if (cacheInvalidated) {
        void sessionHistoryCache.delete(nodeId, sessionId);
      }
      const onlyOptimisticExisting = Boolean(
        existing &&
          existing.length > 0 &&
          existing.every(
            (m) =>
              isOptimisticUserMessage(m) || isOptimisticCommandReceipt(m),
          ),
      );
      const hasTrailingOptimistic = Boolean(
        existing &&
          existing.length > 0 &&
          (isOptimisticUserMessage(existing[existing.length - 1]!) ||
            isOptimisticCommandReceipt(existing[existing.length - 1]!)),
      );
      if (cacheInvalidated) {
        state.messagesBySession[sessionId] = msgs;
        markMessagesDirty(sessionId);
      } else if (!existing || existing.length === 0) {
        if (msgs.length > 0 || !existing) {
          state.messagesBySession[sessionId] = msgs;
          markMessagesDirty(sessionId);
        }
      } else if ((onlyOptimisticExisting || hasTrailingOptimistic) && msgs.length > 0) {
        state.messagesBySession[sessionId] = mergeSnapshotMessages(
          existing,
          msgs,
        );
        markMessagesDirty(sessionId);
      } else if (msgs.length > 0) {
        const existingIds = new Set(existing.map((m) => m.id));
        const firstExistingSeq = existing.reduce(
          (min, m) => (m.seq > 0 && m.seq < min ? m.seq : min),
          Number.POSITIVE_INFINITY,
        );
        const lastExistingSeq = existing.reduce(
          (max, m) => (m.seq > max ? m.seq : max),
          0,
        );
        const earlier = Number.isFinite(firstExistingSeq)
          ? msgs.filter(
              (m) =>
                m.seq > 0 &&
                m.seq < firstExistingSeq &&
                !existingIds.has(m.id),
            )
          : [];
        const newer =
          lastExistingSeq > 0
            ? msgs.filter(
                (m) => m.seq > lastExistingSeq && !existingIds.has(m.id),
              )
            : [];
        if (earlier.length > 0 || newer.length > 0) {
          state.messagesBySession[sessionId] = [
            ...earlier,
            ...existing,
            ...newer,
          ];
          markMessagesDirty(sessionId);
        }
      }
      persistDshSessionToCache(nodeId, sessionId, rawAsOfSeq);
      prefetchScheduler.scheduleHost(nodeId);
    } else if (histRes && !histRes.ok) {
      const errRaw = histRes.error?.trim() || histRes.code?.trim();
      errorStore.recordError({
        scope: "session",
        hostId: nodeId,
        sessionId,
        code: histRes.code,
        rawError: histRes.error ?? histRes.code,
        message: errRaw ? formatUserError(errRaw) : "加载会话历史失败",
      });
      if (!state.messagesBySession[sessionId]?.length) {
        state.historyStatusBySession[sessionId] = "error";
      }
    }
    emit();
  };

  const followActive = async (
    nodeId: string,
    sessionId: string,
  ): Promise<void> => {
    const mySeq = ++followSeq;
    clearSnapshotGraceTimers();

    // Always unfollow any previously followed DSH session before switching,
    // including DSH -> ACP transitions so stale DSH streams never leak.
    if (
      followed &&
      (followed.nodeId !== nodeId || followed.sessionId !== sessionId)
    ) {
      const prev = followed;
      followed = null;
      void safeInvoke(() => api.sessions?.unfollow(prev));
    }

    const hostOnline = isHostOnlineAndVisible(nodeId);
    const hasSessionSummary = state.sessions.some((s) => s.id === sessionId);
    let cached: SessionHistoryCacheEntry | null =
      cachedHydratedBySession.get(sessionId) ??
      sessionHistoryCache.getSync(nodeId, sessionId);
    if (
      !cached &&
      !sessionHistoryCache.isNoop &&
      !sessionId.startsWith("draft:") &&
      !hasRealSessionMessages(sessionId)
    ) {
      if (hostOnline && markHistoryLoadingIfUnpopulated(sessionId)) {
        emit();
      }
      cached = await sessionHistoryCache.get(nodeId, sessionId);
      if (followSeq !== mySeq) return;
    }

    const hostOnlineNow = isHostOnlineAndVisible(nodeId);
    const hasSummaryNow = state.sessions.some((s) => s.id === sessionId);
    if (cached && cached.messages.length > 0 && !hasRealSessionMessages(sessionId)) {
      if (
        hydrateSessionFromCache(sessionId, cached, {
          markReady: hasSummaryNow,
        })
      ) {
        if (!hostOnlineNow && state.historyStatusBySession?.[sessionId] === "loading") {
          state.historyStatusBySession[sessionId] = "idle";
        } else if (hostOnlineNow && !hasSummaryNow) {
          if (!state.historyStatusBySession) state.historyStatusBySession = {};
          state.historyStatusBySession[sessionId] = "loading";
        }
        emit();
      }
    } else if (!hostOnlineNow) {
      if (state.historyStatusBySession?.[sessionId] === "loading") {
        state.historyStatusBySession[sessionId] = "idle";
        emit();
      }
    } else if (!hasSummaryNow && !sessionId.startsWith("draft:")) {
      if (!state.historyStatusBySession) state.historyStatusBySession = {};
      if (state.historyStatusBySession[sessionId] !== "loading") {
        state.historyStatusBySession[sessionId] = "loading";
        emit();
      }
    } else if (markHistoryLoadingIfUnpopulated(sessionId)) {
      emit();
    }

    if (!hostOnlineNow) {
      return;
    }

    if (isAcpSessionId(sessionId)) {
      if (cached) {
        acpPoller.seedFromCache?.(sessionId, cached);
      }
      const target = state.sessions.find((s) => s.id === sessionId);
      const isBusyTarget = Boolean(
        !target?.archived &&
          (target?.status === "running" ||
            target?.status === "approval" ||
            target?.status === "question"),
      );
      const promoteToPollingIfActive = (): void => {
        if (followSeq !== mySeq || state.activeSessionId !== sessionId) return;
        const latestTarget = state.sessions.find((s) => s.id === sessionId);
        if (latestTarget?.archived) return;
        if (
          !latestTarget &&
          state.historyStatusBySession?.[sessionId] === "error"
        ) {
          return;
        }
        if (acpPoller.isPolling?.(sessionId)) return;
        const isBusyNow = Boolean(
          latestTarget &&
            (latestTarget.status === "running" ||
              latestTarget.status === "approval" ||
              latestTarget.status === "question"),
        );
        if (isBusyNow) {
          acpPoller.startPolling(nodeId, sessionId);
        } else {
          acpPoller.startPolling(nodeId, sessionId, {
            deferMs: idleWatchFollowupDelayMs,
          });
        }
      };
      if (isBusyTarget) {
        if (followSeq !== mySeq || state.activeSessionId !== sessionId) return;
        acpPoller.startPolling(nodeId, sessionId);
      } else if (cached && isCacheWatermarkFresh(cached, target)) {
        // Fresh idle ACP watermark: skip blocking wait while keeping cursor aligned.
        void acpPoller.pollOnce(nodeId, sessionId).then(() => {
          promoteToPollingIfActive();
        });
        prefetchScheduler.scheduleHost(nodeId);
      } else {
        await acpPoller.pollOnce(nodeId, sessionId);
        promoteToPollingIfActive();
        prefetchScheduler.scheduleHost(nodeId);
      }
      syncActiveSubagentPolling();
      return;
    }

    syncActiveSubagentPolling();

    if (cached) {
      cachedHydratedBySession.set(sessionId, cached);
    }

    followed = { nodeId, sessionId };
    const targetSession = state.sessions.find((s) => s.id === sessionId);
    // Metis-delegated DSH children are ordinary top-level DSH sessions under the hood
    // (their `origin: "subagent"` / `parentSessionId` come from Metis policy metadata,
    // not DSH's session header); only DSH-native subagents use DSH subagent addressing.
    const subagent: SubagentSessionRef | undefined =
      targetSession?.origin === "subagent" &&
      targetSession.parentSessionId &&
      targetSession.subagentSource !== "metis-delegation"
        ? {
            parentSessionId: targetSession.parentSessionId,
            mode: targetSession.subagentMode ?? ("unknown" as const),
          }
        : undefined;

    let snapshotArrived = false;
    const onSnap = () => {
      snapshotArrived = true;
    };
    let listenerSet = snapshotListeners.get(sessionId);
    if (!listenerSet) {
      listenerSet = new Set();
      snapshotListeners.set(sessionId, listenerSet);
    }
    listenerSet.add(onSnap);

    const removeListener = () => {
      const set = snapshotListeners.get(sessionId);
      if (!set) return;
      set.delete(onSnap);
      if (set.size === 0) snapshotListeners.delete(sessionId);
    };

    const followRes = await safeInvoke(() =>
      api.sessions?.follow({
        nodeId,
        sessionId,
        ...(subagent ? { subagent } : {}),
      }),
    );

    if (followSeq !== mySeq) {
      removeListener();
      return;
    }

    let clearedFollowError = false;
    if (followRes?.ok) {
      clearedFollowError = errorStore.clearSessionErrors(sessionId);
    } else if (followRes && !followRes.ok && followRes.code !== "UNSUPPORTED_METHOD") {
      const followErr = followRes.error
        ? formatUserError(followRes.error)
        : "会话订阅失败";
      errorStore.recordError({
        scope: "session",
        hostId: nodeId,
        sessionId,
        code: followRes.code,
        rawError: followRes.error ?? followRes.code,
        message: followErr,
      });
    }

    if (snapshotArrived) {
      removeListener();
      if (
        clearedFollowError ||
        (followRes && !followRes.ok && followRes.code !== "UNSUPPORTED_METHOD")
      ) {
        emit();
      }
      return;
    }

    // Fall back immediately to `chat:history` only if `sessions:follow` failed
    // or if no stream channel is attached (e.g., read-only / unit test mocks).
    if (!followRes?.ok || !api.sessions?.follow || !hasStreamChannel) {
      removeListener();
      if (api.chat?.history) {
        await fetchHistoryFallback(nodeId, sessionId, subagent, mySeq);
      } else {
        if (!state.messagesBySession[sessionId]?.length) {
          if (!state.historyStatusBySession) state.historyStatusBySession = {};
          state.historyStatusBySession[sessionId] = "error";
        }
        emit();
      }
      return;
    }

    if (clearedFollowError) {
      emit();
    }

    // Stream channel is active and `sessions:follow` succeeded: wait up to
    // `followSnapshotGraceMs` for the authoritative `session.snapshot` push
    // before falling back to `chat:history`.
    const timer = setTimeout(() => {
      snapshotGraceTimers.delete(sessionId);
      removeListener();
      if (followSeq !== mySeq || snapshotArrived) return;
      void fetchHistoryFallback(nodeId, sessionId, subagent, mySeq);
    }, Math.max(0, followSnapshotGraceMs));
    snapshotGraceTimers.set(sessionId, timer);
  };

  const transitionActiveSession = (
    result: ReconcileActiveSessionResult,
  ): void => {
    if (!result.changed) return;
    pendingMissingSelectId = null;
    state.pendingSessionHostId = null;
    if (result.previousActiveId) {
      const prevNodeId =
        result.previousActiveSession?.hostId ??
        nodeIdFor(result.previousActiveId);
      unfollowSession(prevNodeId, result.previousActiveId);
    }
    const next = result.nextActiveSession;
    if (next) {
      clearSessionUnreadOnSelect(state.sessions, next);
      state.activeWorkspace = {
        hostId: next.hostId,
        project: next.project,
        cwd: next.cwd,
      };
      void followActive(next.hostId, next.id);
      void refreshCommandsForSession(next);
      if (next.hostId && next.cwd) {
        void extra.refreshWorkspaceGit(next.hostId, next.cwd, {
          mode: "head",
          sessionId: next.id,
        });
      }
    } else {
      selectSeq += 1;
      followSeq += 1;
      syncActiveSubagentPolling();
    }
  };

  const buildSessionHydrateOptions = (): HydrateNodeOptions => ({
    abortingSessions,
    optimisticRunningUntil,
    now,
    onAuthoritativeSessionIds: (ids) => {
      for (const id of ids) {
        knownSessionHostById.delete(id);
        eventUpsertedSessionById.delete(id);
      }
    },
    shouldPreserveSession: (session, fetchStartedAtMs) => {
      const rec = eventUpsertedSessionById.get(session.id);
      if (!rec) return false;
      return (
        rec.atMs >= fetchStartedAtMs || state.activeSessionId === session.id
      );
    },
    onSessionsRemoved: (removedHostId, removedIds) => {
      for (const id of removedIds) {
        knownSessionHostById.delete(id);
        deleteOptimisticWorkBinding(id, removedHostId);
        eventUpsertedSessionById.delete(id);
        acpPoller.stopPolling(id);
        autoPolledSubagentIds.delete(id);
        cachedHydratedBySession.delete(id);
        markMessagesDirty(id);
        void sessionHistoryCache.delete(removedHostId, id);
      }
    },
  });

  const hydrateAndSync = async (
    nodeId: string,
    hydrateOpts?: { readonly awaitTier2?: boolean },
  ): Promise<void> => {
    const existingFlight = inFlightHydrateByNode.get(nodeId);
    if (existingFlight) {
      await existingFlight;
      if (hydrateOpts?.awaitTier2) {
        const pendingTier2 = inFlightTier2ByNode.get(nodeId);
        if (pendingTier2) await pendingTier2;
      }
      return;
    }

    let tier2Promise: Promise<void> | undefined;
    const run = (async (): Promise<void> => {
      const targetHost = state.hosts.find((h) => h.id === nodeId);
      if (
        !targetHost ||
        targetHost.status !== "online" ||
        targetHost.lifecycle === "hidden"
      ) {
        return;
      }

      const hydration = ensureHostHydration(state, nodeId);
      if (hydration.tier1 === "idle" || hydration.tier1 === "error") {
        hydration.tier1 = "loading";
        emit();
      }

      const prevSessions = [...state.sessions];
      const catalogRequestToken = hostSubscriptions?.beginCatalogRequest(nodeId);
      const tier1 = await hydrateNodeTier1(api, state, nodeId, {
        ...buildSessionHydrateOptions(),
        shouldApplyCatalogSeq: (seq) => {
          if (!hostSubscriptions) return true;
          return hostSubscriptions.claimCatalogSeq(
            nodeId,
            seq,
            catalogRequestToken,
          );
        },
      });
      if (!tier1) return;
      workspacesByNode.set(nodeId, tier1.wsData);
      if (tier1.catalogSeq !== undefined) {
        hostSubscriptions?.ensureCatalogFeedStarted(nodeId);
      }

      for (const [sid, rec] of [...eventUpsertedSessionById.entries()]) {
        if (
          rec.item.hostId === nodeId &&
          state.activeSessionId !== sid &&
          !state.sessions.some((s) => s.id === sid)
        ) {
          eventUpsertedSessionById.delete(sid);
        }
      }

      // Defensive reconciliation: if activeSessionId was deleted remotely, transition cleanly;
      // if activeSessionId is empty and activeWorkspace is explicitly set, preserve workspace-only view;
      // only auto-select a fallback when both activeSessionId and activeWorkspace are empty (and no draft).
      // Preserve an explicitly selected unhydrated session (e.g. Chief delegation jump) until hydrated or switched away.
      const resolvedPendingActiveTarget =
        pendingMissingSelectId &&
        state.activeSessionId === pendingMissingSelectId
          ? state.sessions.find(
              (s) => s.id === pendingMissingSelectId && s.hostId === nodeId,
            )
          : undefined;
      if (
        pendingMissingSelectId &&
        state.sessions.some((s) => s.id === pendingMissingSelectId)
      ) {
        pendingMissingSelectId = null;
        state.pendingSessionHostId = null;
      }
      if (resolvedPendingActiveTarget) {
        clearSessionUnreadOnSelect(state.sessions, resolvedPendingActiveTarget);
        state.activeWorkspace = {
          hostId: resolvedPendingActiveTarget.hostId,
          project: resolvedPendingActiveTarget.project,
          cwd: resolvedPendingActiveTarget.cwd,
        };
        errorStore.clearSessionErrors(resolvedPendingActiveTarget.id);
        if (resolvedPendingActiveTarget.cwd) {
          void extra.refreshWorkspaceGit(
            resolvedPendingActiveTarget.hostId,
            resolvedPendingActiveTarget.cwd,
            {
              mode: "head",
              sessionId: resolvedPendingActiveTarget.id,
            },
          );
        }
      }
      const preservePendingMissingActive = Boolean(
        state.activeSessionId &&
          state.activeSessionId === pendingMissingSelectId &&
          !state.sessions.some((s) => s.id === state.activeSessionId),
      );
      const transition = preservePendingMissingActive
        ? {
            changed: false,
            previousActiveId: state.activeSessionId,
            previousActiveSession: null,
            nextActiveSession: null,
          }
        : reconcileActiveSession(state, { prevSessions });
      if (transition.changed) {
        transitionActiveSession(transition);
      }
      syncActiveSubagentPolling();
      emit();

      // Avoid duplicate commands:list when transitionActiveSession already triggered refreshCommandsForSession.
      if (!transition.changed) {
        refreshActiveCommands(nodeId);
        const activeId = state.activeSessionId;
        if (
          activeId &&
          !activeId.startsWith("draft:") &&
          activeSelectHydrating?.sessionId !== activeId
        ) {
          const activeTarget = state.sessions.find((s) => s.id === activeId);
          const activeOnNode =
            activeTarget?.hostId === nodeId ||
            (!activeTarget && resolveKnownNodeIdFor(activeId) === nodeId);
          const activeHistStatus = state.historyStatusBySession?.[activeId];
          const alreadyFollowingActive = isAcpSessionId(activeId)
            ? Boolean(acpPoller.isPolling?.(activeId))
            : Boolean(
                followed?.nodeId === nodeId && followed?.sessionId === activeId,
              );
          if (
            activeOnNode &&
            (activeHistStatus === undefined ||
              activeHistStatus === "idle" ||
              (Boolean(resolvedPendingActiveTarget) &&
                activeHistStatus === "error")) &&
            !alreadyFollowingActive &&
            (!hasRealSessionMessages(activeId) ||
              Boolean(resolvedPendingActiveTarget))
          ) {
            void followActive(nodeId, activeId);
          }
        }
      }

      prefetchScheduler.scheduleHost(nodeId);

      // Tier 2 runs asynchronously in the background and NEVER blocks Tier 1 first paint.
      const existingTier2 = inFlightTier2ByNode.get(nodeId);
      if (existingTier2) {
        tier2Promise = existingTier2;
      } else {
        const tier2Task = (async () => {
          const updated = await hydrateNodeTier2(api, state, nodeId, tier1);
          if (updated) emit();
          const hydratedHost = state.hosts.find((h) => h.id === nodeId);
          if (hydratedHost?.status === "online") {
            const needsPathCheck = hydratedHost.workspaceEntries?.some(
              (entry) => Boolean(entry.cwd) && entry.isGitRepo === undefined,
            );
            if (api.workspaces?.gitWorktrees) {
              void extra.discoverHostWorktrees([nodeId]);
            } else if (needsPathCheck) {
              void extra.checkWorkspacePaths(nodeId);
            }
          }
        })().finally(() => {
          if (inFlightTier2ByNode.get(nodeId) === tier2Task) {
            inFlightTier2ByNode.delete(nodeId);
          }
        });
        inFlightTier2ByNode.set(nodeId, tier2Task);
        tier2Promise = tier2Task;
      }
    })();

    inFlightHydrateByNode.set(nodeId, run);
    try {
      await run;
    } finally {
      if (inFlightHydrateByNode.get(nodeId) === run) {
        inFlightHydrateByNode.delete(nodeId);
      }
    }
    if (hydrateOpts?.awaitTier2 && tier2Promise) {
      await tier2Promise;
    }
  };

  const resolveWorkspaceInfo = (
    nodeId: string,
    ref: string,
  ):
    | { readonly id: string; readonly title: string; readonly path: string }
    | undefined => {
    const trimmed = ref.trim();
    const entries = workspacesByNode.get(nodeId)?.entries ?? [];
    if (!trimmed) return entries[0];
    return entries.find(
      (e) => e.id === trimmed || e.title === trimmed || e.path === trimmed,
    );
  };

  const resolveWorkspaceId = (
    nodeId: string,
    ref: string,
  ): string | undefined => {
    const trimmed = ref.trim();
    if (!trimmed) return undefined;
    return resolveWorkspaceInfo(nodeId, trimmed)?.id;
  };

  const applyCoordinator = (
    coord: CoordinatorSnapshot,
    hydrateNew = false,
  ): void => {
    const prevById = new Map(state.hosts.map((h) => [h.id, h]));
    const prevOnline = new Set(
      state.hosts.filter((h) => h.status === "online").map((h) => h.id),
    );
    state.hosts = normalizeHostNodes(
      coord,
      state.hiddenHostIds,
      state.hosts,
    ).map((h) => {
      const prevEntries = prevById.get(h.id)?.workspaceEntries;
      if (!prevEntries) return h;
      const workspaceEntries: readonly WorkspaceEntry[] | undefined =
        h.status === "online"
          ? prevEntries.map((e) => ({ ...e }))
          : stripOfflineWorkspacePathStatus(prevEntries);
      return {
        ...h,
        ...(workspaceEntries ? { workspaceEntries } : {}),
      };
    });
    if (coord.hubUrl !== undefined) state.hubUrl = coord.hubUrl;
    state.hubConnected = coord.hubConnected;
    const rawHubErr = coord.hubError?.trim();
    if (coord.hubConnected || !rawHubErr) {
      state.hubError = null;
      errorStore.dismissError("global:hub");
    } else {
      const formattedHubErr = formatUserError(rawHubErr, { source: "hub" });
      state.hubError = formattedHubErr;
      errorStore.recordError({
        id: "global:hub",
        scope: "global",
        message: formattedHubErr,
        rawError: rawHubErr,
      });
    }
    errorStore.dismissError("global:bootstrap");
    if (coord.publicKeyPem) state.publicKeyPem = coord.publicKeyPem;
    if (coord.deviceId) {
      state.deviceId = coord.deviceId;
      state.identityFingerprint = `ed25519:${coord.deviceId.slice(0, 19)}`;
    }
    if (coord.deviceLabel !== undefined) state.deviceLabel = coord.deviceLabel;
    state.bootStatus = "ready";
    for (const h of state.hosts) {
      if (h.status === "online") {
        errorStore.clearHostErrors(h.id);
      }
      const prev = prevById.get(h.id);
      const prevStatus = prev?.status;
      const becameHidden = prev?.lifecycle !== "hidden" && h.lifecycle === "hidden";
      if (prevStatus !== h.status) {
        acpPoller.onHostStatusChanged?.(h.id, h.status);
        if (h.status !== "online") {
          clearDelegationDiscoveryTimer(h.id);
          prefetchScheduler.preempt("host_offline");
          prefetchScheduler.clearHost(h.id);
        }
      } else if (becameHidden) {
        clearDelegationDiscoveryTimer(h.id);
      }
    }
    hostSubscriptions?.syncHosts();
    emit();
    if (hydrateNew) {
      for (const h of state.hosts) {
        if (
          h.status === "online" &&
          h.lifecycle !== "hidden" &&
          !prevOnline.has(h.id)
        ) {
          void hydrateAndSync(h.id);
        }
      }
    }
  };

  const refreshLiveState = async (): Promise<void> => {
    const [snapRes, cfgRes, zoomRes] = await Promise.all([
      safeInvoke(() => api.workbench?.snapshot()),
      safeInvoke(() => api.config?.get()),
      safeInvoke(() => api.view?.getZoom()),
    ]);
    if (cfgRes?.ok && cfgRes.data) {
      errorStore.dismissError("global:config");
      applyPublicConfig(state, cfgRes.data);
    } else if (cfgRes && !cfgRes.ok) {
      errorStore.recordError({
        id: "global:config",
        scope: "global",
        code: cfgRes.code,
        rawError: cfgRes.error ?? cfgRes.code,
        message: cfgRes.error
          ? formatUserError(cfgRes.error)
          : "加载配置失败",
      });
    }
    if (
      zoomRes?.ok &&
      zoomRes.data &&
      Number.isFinite(zoomRes.data.zoomFactor)
    ) {
      state.zoomFactor = zoomRes.data.zoomFactor;
    }
    if (snapRes?.ok && snapRes.data) {
      errorStore.dismissError("global:bootstrap");
      applyCoordinator(snapRes.data, false);
    } else {
      if (snapRes && !snapRes.ok) {
        errorStore.recordError({
          id: "global:bootstrap",
          scope: "global",
          code: snapRes.code,
          rawError: snapRes.error ?? snapRes.code,
          message: snapRes.error
            ? formatUserError(snapRes.error)
            : "获取工作台状态失败",
        });
      }
      if (state.hosts.length === 0 && state.bootStatus === "booting") {
        state.bootStatus = "error";
      }
      emit();
    }

    const onlineVisible = state.hosts.filter(
      (h) => h.status === "online" && h.lifecycle !== "hidden",
    );
    await Promise.all(onlineVisible.map((h) => hydrateAndSync(h.id)));
  };

  const workActions = createElectronWorkActions(api, state, emit, now, {
    mergeOptimisticBridge: (nodeId, fetchStartedAtMs, bridge) => {
      const nodeHints = optimisticWorkBindingsByNode.get(nodeId);
      if (!nodeHints || nodeHints.size === 0) return bridge;
      let nextBindings: Record<string, string> | null = null;
      for (const [sid, entry] of [...nodeHints.entries()]) {
        if (
          entry.recordedAt < fetchStartedAtMs ||
          bridge.sessionBindings?.[sid] === entry.workId
        ) {
          // Either this bridge fetch started AFTER the optimistic hint was recorded,
          // or the server already confirmed this exact binding.
          nodeHints.delete(sid);
          continue;
        }
        if (!nextBindings) {
          nextBindings = { ...bridge.sessionBindings };
        }
        nextBindings[sid] = entry.workId;
      }
      if (nodeHints.size === 0) {
        optimisticWorkBindingsByNode.delete(nodeId);
      }
      if (!nextBindings) return bridge;
      return {
        ...bridge,
        sessionBindings: nextBindings as typeof bridge.sessionBindings,
      };
    },
    onWorkDispatched: (nodeId, response) => {
      const dispatchedSessionId = response.sessionId?.trim();
      if (dispatchedSessionId) {
        rememberKnownSessionHost(dispatchedSessionId, nodeId);
        if (response.work?.id) {
          let nodeHints = optimisticWorkBindingsByNode.get(nodeId);
          if (!nodeHints) {
            nodeHints = new Map();
            optimisticWorkBindingsByNode.set(nodeId, nodeHints);
          }
          nodeHints.set(dispatchedSessionId, {
            workId: response.work.id,
            recordedAt: now(),
          });
        }
      }
      schedulePostMutationHydrate(nodeId);
    },
    onSessionBindingMutated: (nodeId, sessionId, workId) => {
      if (!sessionId) return;
      if (workId) {
        let nodeHints = optimisticWorkBindingsByNode.get(nodeId);
        if (!nodeHints) {
          nodeHints = new Map();
          optimisticWorkBindingsByNode.set(nodeId, nodeHints);
        }
        nodeHints.set(sessionId, {
          workId,
          recordedAt: now(),
        });
      } else {
        deleteOptimisticWorkBinding(sessionId, nodeId);
      }
    },
    isWorkStreamSupervised: (nodeId) =>
      hostSubscriptions?.isWorkStreamActive(nodeId) ?? false,
  });
  hostSubscriptions = createHostSubscriptionSupervisor({
    api,
    state,
    emit,
    now,
    ...(opts?.isDocumentHidden !== undefined
      ? { isDocumentHidden: opts.isDocumentHidden }
      : {}),
    ...(opts?.workStreamWaitMs !== undefined
      ? { workWaitMs: opts.workStreamWaitMs }
      : {}),
    ...(opts?.workStreamCoalesceMs !== undefined
      ? { workCoalesceMs: opts.workStreamCoalesceMs }
      : {}),
    ...(opts?.workStreamMinEmptyPollMs !== undefined
      ? { workMinEmptyPollMs: opts.workStreamMinEmptyPollMs }
      : {}),
    ...(opts?.catalogStreamWaitMs !== undefined
      ? { catalogWaitMs: opts.catalogStreamWaitMs }
      : {}),
    ...(opts?.catalogStreamMinEmptyPollMs !== undefined
      ? { catalogMinEmptyPollMs: opts.catalogStreamMinEmptyPollMs }
      : {}),
    loadWorkDigest: (nodeId) =>
      workActions.loadWorkDigest
        ? workActions.loadWorkDigest(nodeId)
        : Promise.resolve(),
    loadWorkBridge: (nodeId) =>
      workActions.loadWorkBridge
        ? workActions.loadWorkBridge(nodeId)
        : Promise.resolve(),
    getWorkAutopilot: (nodeId) =>
      workActions.getWorkAutopilot
        ? workActions.getWorkAutopilot(nodeId)
        : Promise.resolve(),
    getWorkspaceData: (nodeId) => workspacesByNode.get(nodeId),
    getSessionHydrateOptions: () => buildSessionHydrateOptions(),
    onSessionsReconciled: (nodeId, prevSessions) => {
      for (const [sid, rec] of [...eventUpsertedSessionById.entries()]) {
        if (
          rec.item.hostId === nodeId &&
          state.activeSessionId !== sid &&
          !state.sessions.some((s) => s.id === sid)
        ) {
          eventUpsertedSessionById.delete(sid);
        }
      }
      const preservePendingMissingActive = Boolean(
        state.activeSessionId &&
          state.activeSessionId === pendingMissingSelectId &&
          !state.sessions.some((s) => s.id === state.activeSessionId),
      );
      if (!preservePendingMissingActive) {
        const transition = reconcileActiveSession(state, { prevSessions });
        if (transition.changed) {
          transitionActiveSession(transition);
        }
      }
      syncActiveSubagentPolling();
    },
    onSessionCatalogHint: (nodeId) => {
      if (!hostSubscriptions?.isCatalogStreamActive(nodeId)) {
        schedulePostMutationHydrate(nodeId);
      }
    },
  });
  const scheduleWorkBridgeRefresh = (nodeId: string): void => {
    if (!nodeId || !isHostOnlineAndVisible(nodeId)) return;
    if (state.workByNode?.[nodeId]?.status === "unsupported") return;
    const nowMs = now();
    const last = lastWorkBridgeHintRefreshAtByNode.get(nodeId) ?? 0;
    const elapsed = nowMs - last;
    if (elapsed < WORK_BRIDGE_HINT_REFRESH_COOLDOWN_MS) {
      if (!workBridgeHintRefreshTimers.has(nodeId)) {
        const delayMs = Math.max(
          1,
          WORK_BRIDGE_HINT_REFRESH_COOLDOWN_MS - elapsed,
        );
        const timer = setTimeout(() => {
          workBridgeHintRefreshTimers.delete(nodeId);
          if (!isHostOnlineAndVisible(nodeId)) return;
          if (state.workByNode?.[nodeId]?.status === "unsupported") return;
          lastWorkBridgeHintRefreshAtByNode.set(nodeId, now());
          void workActions.loadWorkBridge?.(nodeId);
        }, delayMs);
        if (typeof timer === "object" && timer !== null && "unref" in timer) {
          (timer as { unref?: () => void }).unref?.();
        }
        workBridgeHintRefreshTimers.set(nodeId, timer);
      }
      return;
    }
    const existingTimer = workBridgeHintRefreshTimers.get(nodeId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      workBridgeHintRefreshTimers.delete(nodeId);
    }
    lastWorkBridgeHintRefreshAtByNode.set(nodeId, nowMs);
    void workActions.loadWorkBridge?.(nodeId);
  };
  scheduleWorkBridgeRefreshRef = scheduleWorkBridgeRefresh;

  const extra = createElectronExtraActions({
    api,
    state,
    emit,
    recordError,
    applyCoordinator,
    hydrateAndSync,
    refreshLiveState,
    followActive,
    acpPoller,
    runtimeRegistry,
    createSession: (nodeId, workspaceId, initialDraftGit, opts) =>
      sessionActions.createSession(nodeId, workspaceId, initialDraftGit, opts),
    onRefreshCommands: (target) => {
      void refreshCommandsForSession(target);
    },
    onActiveSessionTransition: transitionActiveSession,
    onHostRemoved: (hostId) => {
      hostSubscriptions?.removeHost(hostId);
      clearDelegationDiscoveryTimer(hostId);
      lastMissingChildHydrateAtByNode.delete(hostId);
      const removedPendingId =
        state.pendingSessionHostId === hostId ||
        (pendingMissingSelectId !== null &&
          knownSessionHostById.get(pendingMissingSelectId) === hostId)
          ? pendingMissingSelectId
          : null;
      if (state.pendingSessionHostId === hostId) {
        state.pendingSessionHostId = null;
      }
      if (removedPendingId) {
        pendingMissingSelectId = null;
        if (
          state.activeSessionId === removedPendingId &&
          !state.sessions.some((s) => s.id === removedPendingId)
        ) {
          state.activeSessionId = "";
        }
      }
      for (const [sid, hintedHostId] of [...knownSessionHostById.entries()]) {
        if (hintedHostId === hostId) knownSessionHostById.delete(sid);
      }
      for (const [sid, rec] of [...eventUpsertedSessionById.entries()]) {
        if (rec.item.hostId === hostId) eventUpsertedSessionById.delete(sid);
      }
      prefetchScheduler.clearHost(hostId);
      void sessionHistoryCache.clearHost(hostId);
      syncActiveSubagentPolling();
    },
  });
  const sessionActions = createElectronSessionActions({
    api,
    state,
    emit,
    recordError,
    nodeIdFor,
    resolveWorkspaceId,
    resolveWorkspaceInfo,
    followActive,
    hydrateAndSync,
    acpPoller,
    runtimeRegistry,
    abortingSessions,
    optimisticRunningUntil,
    onGitRefresh: (hostId, cwd, sessionId) => {
      void extra.refreshWorkspaceGit(hostId, cwd, {
        mode: "head",
        ...(sessionId ? { sessionId } : {}),
      });
    },
    onWorktreeListRefresh: (hostId, cwd) => {
      void extra.listWorkspaceWorktrees(hostId, cwd);
    },
    onRefreshCommands: (target) => {
      void refreshCommandsForSession(target);
    },
    onActiveSessionTransition: transitionActiveSession,
    onActiveSessionChanged: () => {
      pendingMissingSelectId = null;
      state.pendingSessionHostId = null;
      selectSeq += 1;
      followSeq += 1;
      syncActiveSubagentPolling();
    },
    onSessionsDeleted: (hostId, sessionIds) => {
      for (const id of sessionIds) {
        knownSessionHostById.delete(id);
        deleteOptimisticWorkBinding(id, hostId);
        eventUpsertedSessionById.delete(id);
        acpPoller.stopPolling(id);
        autoPolledSubagentIds.delete(id);
        cachedHydratedBySession.delete(id);
        void sessionHistoryCache.delete(hostId, id);
      }
    },
    onInvalidateSessionHistoryCache: async (hostId, sessionId) => {
      cachedHydratedBySession.delete(sessionId);
      await sessionHistoryCache.delete(hostId, sessionId);
    },
    onUserActivityPreempt: (reason) => {
      prefetchScheduler.preempt(reason);
    },
    onMessagesMutated: markMessagesDirty,
    onDraftMaterializedForWork: (nodeId, sessionId, workId, opts) => {
      if (opts?.alreadyBound) {
        let nodeHints = optimisticWorkBindingsByNode.get(nodeId);
        if (!nodeHints) {
          nodeHints = new Map();
          optimisticWorkBindingsByNode.set(nodeId, nodeHints);
        }
        nodeHints.set(sessionId, {
          workId,
          recordedAt: now(),
        });
        const nodeWork = state.workByNode?.[nodeId];
        if (nodeWork?.bridge) {
          state.workByNode = {
            ...state.workByNode,
            [nodeId]: {
              ...nodeWork,
              bridge: {
                ...nodeWork.bridge,
                sessionBindings: {
                  ...nodeWork.bridge.sessionBindings,
                  [sessionId]: workId,
                },
              },
            },
          };
          emit();
        }
        void workActions.loadWorkBridge?.(nodeId);
        return;
      }
      if (!workActions.bindSessionToWork) return;
      void workActions
        .bindSessionToWork(nodeId, {
          action: "bind",
          sessionId,
          workId,
        })
        .then(() => workActions.loadWorkBridge?.(nodeId));
    },
  });

  (api.stream?.onBatch ?? api.onStreamBatch)?.((batch) => {
    const changed = applyElectronStreamBatch(batch, state, {
      abortingSessions,
      optimisticRunningUntil,
      onCoordinator: (coord) => applyCoordinator(coord, true),
      onHydrateNode: (nodeId) => {
        void hydrateAndSync(nodeId);
      },
      onRefreshModelsAndSettings: (nodeId) => {
        void hydrateNodeModelsAndSettings(api, state, nodeId).then(emit);
      },
      onGitRefresh: (hostId, cwd, _reason, sessionId) => {
        void extra.refreshWorkspaceGit(hostId, cwd, {
          mode: "head",
          ...(sessionId ? { sessionId } : {}),
        });
      },
      onSessionRemoved: (sessionId, nodeId) => {
        knownSessionHostById.delete(sessionId);
        deleteOptimisticWorkBinding(sessionId, nodeId);
        eventUpsertedSessionById.delete(sessionId);
        unfollowSession(nodeId, sessionId);
        acpPoller.stopPolling(sessionId);
        autoPolledSubagentIds.delete(sessionId);
        cachedHydratedBySession.delete(sessionId);
        const hostId = nodeId ?? nodeIdFor(sessionId);
        if (hostId) {
          void sessionHistoryCache.delete(hostId, sessionId);
        }
      },
      onBeforeSessionSnapshotApply: (
        sessionId,
        nodeId,
        incomingMessages,
        incomingAsOfSeq,
      ) => {
        const hostId = nodeId ?? nodeIdFor(sessionId);
        const cached =
          cachedHydratedBySession.get(sessionId) ??
          (hostId ? sessionHistoryCache.getSync(hostId, sessionId) : null);
        cachedHydratedBySession.delete(sessionId);
        if (
          cached &&
          shouldInvalidateCachedHistory({
            protocol: "dsh",
            cached,
            incomingMessages,
            incomingAsOfSeq,
          })
        ) {
          if (hostId) {
            void sessionHistoryCache.delete(hostId, sessionId);
          }
          return true;
        }
        return false;
      },
      onSessionSnapshot: (sessionId) => {
        notifySessionSnapshot(sessionId);
      },
      onSessionSettled: (sessionId, nodeId, _reason, asOfSeq) => {
        const hostId = nodeId ?? nodeIdFor(sessionId);
        if (hostId) {
          persistDshSessionToCache(hostId, sessionId, asOfSeq);
          prefetchScheduler.scheduleHost(hostId);
        }
      },
      onSessionRunning: () => {
        prefetchScheduler.preempt("session_running");
      },
      onHostStatusChange: (nodeId, nextStatus) => {
        if (nextStatus === "online") {
          errorStore.clearHostErrors(nodeId);
        }
        acpPoller.onHostStatusChanged?.(nodeId, nextStatus);
        if (nextStatus !== "online") {
          clearDelegationDiscoveryTimer(nodeId);
          prefetchScheduler.preempt("host_offline");
          prefetchScheduler.clearHost(nodeId);
        }
        hostSubscriptions?.syncHosts();
      },
      onActiveSessionTransition: transitionActiveSession,
      onMessagesMutated: markMessagesDirty,
      onDelegationToolActivity: (nodeId, _sessionId, phase, childId) => {
        scheduleDelegationChildDiscovery(nodeId, phase, childId);
      },
    });
    if (changed) {
      syncActiveSubagentPolling();
      emit();
    }
  });

  void refreshLiveState();

  const fastModelActions = createElectronFastModelActions({ api });

  const bridge: RendererBridge = {
    ...extra,
    ...fastModelActions,
    ...sessionActions,
    ...workActions,
    async getSnapshot() {
      recomputeHostCounts(state);
      projectScopedErrorsToSnapshot(errorStore, state);
      return cloneDesktopSnapshotShallow(state, {
        cache: snapshotCloneCache,
      });
    },
    refreshLiveState,
    async connectSshNode(request) {
      const res = await safeInvoke(() => api.ssh?.connect(request));
      if (!res?.ok || !res.data) {
        const error = res?.error || res?.code || "SSH 节点连接失败";
        recordError(res, "SSH 节点连接失败");
        return { ok: false, error };
      }
      applyPublicConfig(state, res.data.config);
      applyCoordinator(res.data.snapshot, false);
      await refreshLiveState();
      return { ok: true };
    },
    async selectSession(sessionId, opts) {
      prefetchScheduler.preempt("selectSession");
      const mySelectSeq = ++selectSeq;
      const prevSessionId = state.activeSessionId ?? state.draftSession?.id;
      if (prevSessionId && prevSessionId !== sessionId) {
        errorStore.clearActionErrors(prevSessionId);
      }
      if (state.draftSession) {
        const oldDraftId = state.draftSession.id;
        delete state.messagesBySession[oldDraftId];
        markMessagesDirty(oldDraftId);
        state.draftSession = null;
      }
      state.activeSessionId = sessionId;
      if (
        prevSessionId &&
        prevSessionId !== sessionId &&
        isAcpSessionId(prevSessionId)
      ) {
        acpPoller.releaseFocus?.(prevSessionId);
      }
      followSeq += 1;
      clearSnapshotGraceTimers();
      syncActiveSubagentPolling();
      let target = state.sessions.find((s) => s.id === sessionId);
      const explicitHostId =
        typeof opts?.hostId === "string" && opts.hostId.trim().length > 0
          ? opts.hostId.trim()
          : undefined;
      if (
        !target &&
        explicitHostId &&
        !sessionId.startsWith("draft:") &&
        isUsableHostId(explicitHostId)
      ) {
        rememberKnownSessionHost(sessionId, explicitHostId);
      }
      pendingMissingSelectId =
        !target && !sessionId.startsWith("draft:") ? sessionId : null;
      if (target) {
        knownSessionHostById.delete(sessionId);
        state.pendingSessionHostId = null;
        clearSessionUnreadOnSelect(state.sessions, target);
        state.activeWorkspace = {
          hostId: target.hostId,
          project: target.project,
          cwd: target.cwd,
        };
      }
      const knownHostId =
        target?.hostId ??
        (explicitHostId && isUsableHostId(explicitHostId)
          ? explicitHostId
          : undefined) ??
        resolveKnownNodeIdFor(sessionId);
      if (!target) {
        state.pendingSessionHostId =
          !sessionId.startsWith("draft:") ? (knownHostId ?? null) : null;
      }
      let nid = knownHostId ?? nodeIdFor(sessionId);
      if (
        followed &&
        (followed.sessionId !== sessionId || (nid && followed.nodeId !== nid))
      ) {
        const prev = followed;
        followed = null;
        void safeInvoke(() => api.sessions?.unfollow(prev));
      }
      const hostOnline = Boolean(nid && isHostOnlineAndVisible(nid));
      errorStore.clearSessionErrors(sessionId);
      if (nid && !sessionId.startsWith("draft:")) {
        const cachedSync = sessionHistoryCache.getSync(nid, sessionId);
        if (cachedSync && cachedSync.messages.length > 0) {
          hydrateSessionFromCache(sessionId, cachedSync, {
            markReady: Boolean(target),
          });
        }
      }
      if (!hostOnline) {
        if (state.historyStatusBySession?.[sessionId] === "loading") {
          state.historyStatusBySession[sessionId] = "idle";
        }
      } else if (!target && !sessionId.startsWith("draft:")) {
        if (!state.historyStatusBySession) state.historyStatusBySession = {};
        state.historyStatusBySession[sessionId] = "loading";
      } else {
        markHistoryLoadingIfUnpopulated(sessionId);
      }
      emit();
      const canHydrateMissingTarget =
        !target &&
        Boolean(nid) &&
        !sessionId.startsWith("draft:") &&
        (!isAcpSessionId(sessionId) || typeof api.runtime?.sessions === "function");
      if (canHydrateMissingTarget && nid && hostOnline) {
        const hydrateSingleHostForMissingTarget = async (
          hostId: string,
        ): Promise<boolean> => {
          const hadInFlight = inFlightHydrateByNode.has(hostId);
          await hydrateAndSync(hostId);
          if (selectSeq !== mySelectSeq || state.activeSessionId !== sessionId) {
            return false;
          }
          target = state.sessions.find((s) => s.id === sessionId);
          if (!target && hadInFlight && isHostOnlineAndVisible(hostId)) {
            await hydrateAndSync(hostId);
            if (selectSeq !== mySelectSeq || state.activeSessionId !== sessionId) {
              return false;
            }
            target = state.sessions.find((s) => s.id === sessionId);
          }
          return true;
        };

        activeSelectHydrating = { seq: mySelectSeq, sessionId };
        try {
          const stillCurrent = await hydrateSingleHostForMissingTarget(nid);
          if (!stillCurrent) return;

          // Multi-host fallback: if the initial host does not contain this unhydrated
          // session, hydrate other online visible hosts to discover the actual owner
          // instead of polling the wrong host and surfacing "Unknown ACP session".
          if (!target) {
            const otherOnlineHosts = state.hosts
              .filter(
                (h) =>
                  h.id !== nid &&
                  h.status === "online" &&
                  h.lifecycle !== "hidden",
              )
              .map((h) => h.id);
            if (otherOnlineHosts.length > 0) {
              const hadInFlightByHost = new Map<string, boolean>(
                otherOnlineHosts.map((hostId) => [
                  hostId,
                  inFlightHydrateByNode.has(hostId),
                ]),
              );
              await Promise.all(
                otherOnlineHosts.map((hostId) => hydrateAndSync(hostId)),
              );
              if (
                selectSeq !== mySelectSeq ||
                state.activeSessionId !== sessionId
              ) {
                return;
              }
              target = state.sessions.find((s) => s.id === sessionId);
              if (!target) {
                const retryHosts = otherOnlineHosts.filter(
                  (hostId) =>
                    hadInFlightByHost.get(hostId) &&
                    isHostOnlineAndVisible(hostId),
                );
                if (retryHosts.length > 0) {
                  await Promise.all(
                    retryHosts.map((hostId) => hydrateAndSync(hostId)),
                  );
                  if (
                    selectSeq !== mySelectSeq ||
                    state.activeSessionId !== sessionId
                  ) {
                    return;
                  }
                  target = state.sessions.find((s) => s.id === sessionId);
                }
              }
            }
          }
        } finally {
          if (activeSelectHydrating?.seq === mySelectSeq) {
            activeSelectHydrating = null;
          }
        }
        if (target) {
          nid = target.hostId;
          knownSessionHostById.delete(sessionId);
          pendingMissingSelectId = null;
          state.pendingSessionHostId = null;
          clearSessionUnreadOnSelect(state.sessions, target);
          state.activeWorkspace = {
            hostId: target.hostId,
            project: target.project,
            cwd: target.cwd,
          };
          syncActiveSubagentPolling();
          emit();
        }
      }
      if (target) {
        nid = target.hostId;
        void refreshCommandsForSession(target);
      }
      if (target?.hostId && target?.cwd) {
        void extra.refreshWorkspaceGit(target.hostId, target.cwd, {
          mode: "head",
          sessionId,
        });
      }
      if (nid) await followActive(nid, sessionId);
    },
    async selectWorkspace(ctx: ActiveWorkspaceContext, opts) {
      const nextWorkspace: ActiveWorkspaceContext = {
        hostId: ctx.hostId,
        project: ctx.project,
        cwd: ctx.cwd,
        ...(ctx.worktreePath ? { worktreePath: ctx.worktreePath } : {}),
      };
      const targetCwd = ctx.worktreePath || ctx.cwd;
      if (opts?.selectRecentSession !== false) {
        const currentActive = state.activeSessionId
          ? state.sessions.find((s) => s.id === state.activeSessionId)
          : undefined;
        if (
          currentActive &&
          !currentActive.archived &&
          sessionOrAncestorMatchesWorkspace(
            state.sessions,
            currentActive,
            ctx.hostId,
            targetCwd,
          )
        ) {
          state.activeWorkspace = nextWorkspace;
          emit();
          if (ctx.hostId && targetCwd) {
            void extra.refreshWorkspaceGit(ctx.hostId, targetCwd, {
              mode: "head",
              sessionId: currentActive.id,
            });
          }
          return;
        }
        const matching = state.sessions.filter(
          (s) =>
            !s.archived &&
            !s.isDraft &&
            s.origin !== "subagent" &&
            sessionMatchesTargetWorkspace(s, ctx.hostId, targetCwd),
        );
        if (matching.length > 0) {
          const best = [...matching].sort(
            (a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0),
          )[0]!;
          state.activeWorkspace = nextWorkspace;
          await bridge.selectSession(best.id);
          if (ctx.worktreePath) {
            state.activeWorkspace = nextWorkspace;
            emit();
          }
          return;
        }
      }

      const prevActiveId = state.activeSessionId;
      if (prevActiveId) {
        errorStore.clearActionErrors(prevActiveId);
        const prevNodeId = nodeIdFor(prevActiveId);
        unfollowSession(prevNodeId, prevActiveId);
      }
      if (state.draftSession) {
        const oldDraftId = state.draftSession.id;
        errorStore.clearActionErrors(oldDraftId);
        delete state.messagesBySession[oldDraftId];
        markMessagesDirty(oldDraftId);
        state.draftSession = null;
      }
      state.activeSessionId = "";
      pendingMissingSelectId = null;
      state.pendingSessionHostId = null;
      selectSeq += 1;
      followSeq += 1;
      state.activeWorkspace = nextWorkspace;
      syncActiveSubagentPolling();
      emit();
      if (ctx.hostId && targetCwd) {
        void extra.refreshWorkspaceGit(ctx.hostId, targetCwd, { mode: "head" });
      }
    },
    async resolveApproval(id, decision, note) {
      return await bridge.respondApproval(
        id,
        decision === "allow" ? "allow_once" : "deny",
        note,
      );
    },
    async respondApproval(itemId, decision, redirectNote, target) {
      const explicitSid = target?.sessionId?.trim() || undefined;
      const explicitNodeId = target?.nodeId?.trim() || undefined;
      const matched = explicitSid
        ? state.pendingApprovalsBySession[explicitSid]?.id === itemId
          ? state.pendingApprovalsBySession[explicitSid]
          : Object.values(state.pendingApprovalsBySession).find(
              (ap) => ap.id === itemId && ap.sessionId === explicitSid,
            )
        : Object.values(state.pendingApprovalsBySession).find(
            (ap) => ap.id === itemId,
          );
      const sid = explicitSid ?? matched?.sessionId ?? state.activeSessionId;
      const nodeId = explicitNodeId ?? (sid ? nodeIdFor(sid) : undefined);
      if (!sid || !nodeId) return false;

      const prevApproval = state.pendingApprovalsBySession[sid];
      const targetSession = state.sessions.find((s) => s.id === sid);
      const prevStatus = targetSession?.status;

      // Optimistically dismiss approval card and return to running (or remaining question) immediately
      if (prevApproval?.id === itemId) {
        delete state.pendingApprovalsBySession[sid];
      }
      abortingSessions.delete(sid);
      if (targetSession && targetSession.status === "approval") {
        const nextStatus = state.pendingQuestionsBySession[sid]
          ? "question"
          : "running";
        targetSession.status = nextStatus;
        if (nextStatus === "running") {
          optimisticRunningUntil.set(sid, Date.now() + 8_000);
        }
      }
      emit();

      const rollback = (
        res: ElectronIpcResult | undefined,
        fallback: string,
      ): boolean => {
        if (prevApproval && !state.pendingApprovalsBySession[sid]) {
          state.pendingApprovalsBySession[sid] = prevApproval;
        }
        if (
          targetSession &&
          prevStatus !== undefined &&
          targetSession.status !== "archived"
        ) {
          targetSession.status = prevStatus;
        }
        optimisticRunningUntil.delete(sid);
        recordError(res, fallback, {
          scope: "action",
          hostId: nodeId,
          sessionId: sid,
        });
        return false;
      };

      const optionId = acpPoller.resolvePermissionOptionId(itemId, decision);
      const res = await safeInvoke(() =>
        api.attention?.respondApproval({
          nodeId,
          sessionId: sid,
          approvalId: itemId,
          requestId: itemId,
          decision: mapApprovalDecision(decision),
          ...(optionId ? { optionId } : {}),
          ...(decision === "allow_session" ? { rememberSession: true } : {}),
          ...(redirectNote !== undefined ? { reason: redirectNote } : {}),
        }),
      );
      if (!res?.ok) {
        return rollback(res, "提交审批决定失败");
      }
      acpPoller.clearPermissionOptions?.(itemId);
      if (decision === "allow_session" && api.runtime?.sessionGrantsList) {
        void bridge.listSessionGrants?.(sid);
      }
      if (runtimeRegistry.adapterForSession(sid, targetSession).id !== "dsh") {
        acpPoller.startPolling(nodeId, sid);
      }
      return true;
    },
    async listRoles(nodeId) {
      if (!api.runtime?.rolesList) {
        return {
          ok: true,
          roles: state.rolesByNode?.[nodeId] ?? [],
          supported: false,
        };
      }
      const res = await safeInvoke(() => api.runtime?.rolesList?.({ nodeId }));
      if (!res?.ok || !res.data || !Array.isArray(res.data.roles)) {
        return {
          ok: false,
          roles: state.rolesByNode?.[nodeId] ?? [],
          error: res?.error ? formatUserError(res.error) : "获取角色列表失败",
        };
      }
      if (!state.rolesByNode) state.rolesByNode = {};
      state.rolesByNode[nodeId] = [...res.data.roles];
      const synced = syncDraftSessionWithRolePreset(state, nodeId);
      emit();
      if (synced && state.draftSession?.hostId === nodeId) {
        void refreshCommandsForSession(state.draftSession);
      }
      return {
        ok: true,
        roles: [...res.data.roles],
        supported: res.data.supported !== false,
      };
    },
    async saveRole(nodeId, input) {
      if (!api.runtime?.roleSave) {
        return { ok: false, error: "当前宿主暂不支持保存角色配置" };
      }
      const res = await safeInvoke(() =>
        api.runtime?.roleSave?.({
          nodeId,
          ...(input.spec ? { spec: input.spec } : {}),
          ...(input.patch ? { patch: input.patch } : {}),
          ...(input.markdown ? { markdown: input.markdown } : {}),
        }),
      );
      if (!res?.ok || !res.data?.role) {
        return {
          ok: false,
          error: res?.error ? formatUserError(res.error) : "保存角色配置失败",
        };
      }
      const savedRole = res.data.role;
      if (!state.rolesByNode) state.rolesByNode = {};
      const existing = state.rolesByNode[nodeId] ?? [];
      const idx = existing.findIndex((r) => r.id === savedRole.id);
      state.rolesByNode[nodeId] =
        idx >= 0
          ? existing.map((r, i) => (i === idx ? savedRole : r))
          : [...existing, savedRole];
      const synced = syncDraftSessionWithRolePreset(state, nodeId, {
        roleId: savedRole.id,
        force: true,
      });
      emit();
      if (synced && state.draftSession?.hostId === nodeId) {
        void refreshCommandsForSession(state.draftSession);
      }
      return {
        ok: true,
        role: savedRole,
        markdown: res.data.markdown,
      };
    },
    async deleteRole(nodeId, roleId) {
      if (!api.runtime?.roleDelete) {
        return { ok: false, error: "当前宿主暂不支持删除角色配置" };
      }
      const res = await safeInvoke(() =>
        api.runtime?.roleDelete?.({ nodeId, id: roleId }),
      );
      if (!res?.ok || !res.data?.deleted) {
        return {
          ok: false,
          error: res?.error ? formatUserError(res.error) : "删除角色失败",
        };
      }
      if (res.data.revertedToBuiltin && api.runtime?.rolesList) {
        await bridge.listRoles?.(nodeId);
        const synced = syncDraftSessionWithRolePreset(state, nodeId, {
          roleId,
          force: true,
        });
        if (synced) {
          emit();
          if (state.draftSession?.hostId === nodeId) {
            void refreshCommandsForSession(state.draftSession);
          }
        }
      } else {
        if (!state.rolesByNode) state.rolesByNode = {};
        state.rolesByNode[nodeId] = (state.rolesByNode[nodeId] ?? []).filter(
          (r) => r.id !== roleId,
        );
        const synced = syncDraftSessionWithRolePreset(state, nodeId, { force: true });
        emit();
        if (synced && state.draftSession?.hostId === nodeId) {
          void refreshCommandsForSession(state.draftSession);
        }
      }
      return {
        ok: true,
        id: res.data.id,
        revertedToBuiltin: res.data.revertedToBuiltin,
      };
    },
    async listSkills(nodeId, query) {
      if (!api.runtime?.skillsList) {
        return { ok: true, skills: [], shadowed: [], diagnostics: [], supported: false };
      }
      const res = await safeInvoke(() =>
        api.runtime?.skillsList?.({
          nodeId,
          ...(query?.cwd ? { cwd: query.cwd } : {}),
          ...(query?.roleId ? { roleId: query.roleId } : {}),
          ...(query?.includeDisabled !== undefined
            ? { includeDisabled: query.includeDisabled }
            : {}),
        }),
      );
      if (!res?.ok || !res.data || !Array.isArray(res.data.skills)) {
        return {
          ok: false,
          skills: [],
          error: res?.error ? formatUserError(res.error) : "获取技能列表失败",
        };
      }
      return {
        ok: true,
        skills: [...res.data.skills],
        shadowed: [...(res.data.shadowed ?? [])],
        diagnostics: [...(res.data.diagnostics ?? [])],
        catalogDigest: res.data.catalogDigest,
        supported: res.data.supported !== false,
      };
    },
    async getSkill(nodeId, query) {
      if (!api.runtime?.skillGet) {
        return { ok: false, error: "当前宿主暂不支持读取技能详情" };
      }
      const res = await safeInvoke(() =>
        api.runtime?.skillGet?.({
          nodeId,
          name: query.name,
          ...(query.cwd ? { cwd: query.cwd } : {}),
        }),
      );
      if (!res?.ok || !res.data?.skill) {
        return {
          ok: false,
          error: res?.error ? formatUserError(res.error) : "读取技能详情失败",
        };
      }
      return { ok: true, skill: res.data.skill };
    },
    async mutateSkill(nodeId, req) {
      if (!api.runtime?.skillMutate) {
        return { ok: false, error: "当前宿主暂不支持修改技能配置" };
      }
      const res = await safeInvoke(() =>
        api.runtime?.skillMutate?.({ nodeId, ...req }),
      );
      if (!res?.ok || !res.data?.skill) {
        return {
          ok: false,
          error: res?.error ? formatUserError(res.error) : "更新技能失败",
        };
      }
      if (state.draftSession?.hostId === nodeId) {
        void refreshCommandsForSession(state.draftSession);
      }
      const active = state.sessions.find((s) => s.id === state.activeSessionId);
      if (active && active.hostId === nodeId) {
        void refreshCommandsForSession(active);
      }
      return { ok: true, skill: res.data.skill };
    },
    async deleteSkill(nodeId, query) {
      if (!api.runtime?.skillDelete) {
        return { ok: false, error: "当前宿主暂不支持删除技能" };
      }
      const res = await safeInvoke(() =>
        api.runtime?.skillDelete?.({
          nodeId,
          name: query.name,
          ...(query.cwd ? { cwd: query.cwd } : {}),
        }),
      );
      if (!res?.ok || !res.data?.deleted) {
        return {
          ok: false,
          error: res?.error ? formatUserError(res.error) : "删除技能失败",
        };
      }
      if (state.draftSession?.hostId === nodeId) {
        void refreshCommandsForSession(state.draftSession);
      }
      return { ok: true, name: res.data.name, deleted: true };
    },
    async previewInstallSkill(nodeId, req) {
      if (!api.runtime?.skillInstall) {
        return { ok: false, error: "当前宿主暂不支持安装技能" };
      }
      const res = await safeInvoke(() =>
        api.runtime?.skillInstall?.({ nodeId, ...req, phase: "preview" }),
      );
      if (!res?.ok || !res.data || res.data.phase !== "preview") {
        return {
          ok: false,
          error: res?.error ? formatUserError(res.error) : "预检外部技能失败",
        };
      }
      return { ok: true, data: res.data };
    },
    async applyInstallSkill(nodeId, req) {
      if (!api.runtime?.skillInstall) {
        return { ok: false, error: "当前宿主暂不支持安装技能" };
      }
      const res = await safeInvoke(() =>
        api.runtime?.skillInstall?.({ nodeId, ...req, phase: "apply" }),
      );
      if (!res?.ok || !res.data || res.data.phase !== "apply") {
        return {
          ok: false,
          error: res?.error ? formatUserError(res.error) : "安装技能失败",
        };
      }
      if (state.draftSession?.hostId === nodeId) {
        void refreshCommandsForSession(state.draftSession);
      }
      return { ok: true, installed: [...res.data.installed] };
    },
    async checkSkillUpdates(nodeId, req) {
      if (!api.runtime?.skillCheckUpdates) {
        return { ok: true, entries: [], supported: false };
      }
      const res = await safeInvoke(() =>
        api.runtime?.skillCheckUpdates?.({ nodeId, ...(req ?? {}) }),
      );
      if (!res?.ok || !res.data || !Array.isArray(res.data.entries)) {
        return {
          ok: false,
          entries: [],
          error: res?.error ? formatUserError(res.error) : "检查技能更新失败",
        };
      }
      return {
        ok: true,
        checkedAt: res.data.checkedAt,
        entries: [...res.data.entries],
        supported: res.data.supported !== false,
      };
    },
    async previewSkillUpdate(nodeId, req) {
      if (!api.runtime?.skillUpdate) {
        return { ok: false, error: "当前宿主暂不支持更新技能" };
      }
      const res = await safeInvoke(() =>
        api.runtime?.skillUpdate?.({ nodeId, ...req, phase: "preview" }),
      );
      if (!res?.ok || !res.data || res.data.phase !== "preview") {
        return {
          ok: false,
          error: res?.error ? formatUserError(res.error) : "预检技能更新差异失败",
        };
      }
      return { ok: true, data: res.data };
    },
    async applySkillUpdate(nodeId, req) {
      if (!api.runtime?.skillUpdate) {
        return { ok: false, error: "当前宿主暂不支持更新技能" };
      }
      const res = await safeInvoke(() =>
        api.runtime?.skillUpdate?.({ nodeId, ...req, phase: "apply" }),
      );
      if (!res?.ok || !res.data || res.data.phase !== "apply") {
        return {
          ok: false,
          error: res?.error ? formatUserError(res.error) : "应用技能更新失败",
        };
      }
      return { ok: true, skill: res.data.skill };
    },
    async discoverLocalSkills(nodeId, req) {
      if (!api.runtime?.skillDiscoverLocal) {
        return { ok: true, candidates: [], scannedRoots: [], supported: false };
      }
      const res = await safeInvoke(() =>
        api.runtime?.skillDiscoverLocal?.({ nodeId, ...(req ?? {}) }),
      );
      if (!res?.ok || !res.data || !Array.isArray(res.data.candidates)) {
        return {
          ok: false,
          candidates: [],
          scannedRoots: [],
          error: res?.error ? formatUserError(res.error) : "扫描本机技能目录失败",
        };
      }
      return {
        ok: true,
        candidates: [...res.data.candidates],
        scannedRoots: [...res.data.scannedRoots],
        supported: res.data.supported !== false,
      };
    },
    async auditSkill(nodeId, req) {
      if (!api.runtime?.skillAudit) {
        return { ok: false, error: "当前宿主暂不支持执行安全审查" };
      }
      const res = await safeInvoke(() =>
        api.runtime?.skillAudit?.({ nodeId, ...req }),
      );
      if (!res?.ok || !res.data?.audit) {
        return {
          ok: false,
          error: res?.error ? formatUserError(res.error) : "技能安全审查失败",
        };
      }
      return { ok: true, audit: res.data.audit };
    },
    async getPermissionsBaseline(nodeId) {
      if (!api.runtime?.permissionsGet) {
        return {
          ok: true,
          baseline: state.permissionsBaselineByNode?.[nodeId],
          supported: false,
        };
      }
      const res = await safeInvoke(() =>
        api.runtime?.permissionsGet?.({ nodeId }),
      );
      if (!res?.ok || !res.data?.baseline) {
        return {
          ok: false,
          baseline: state.permissionsBaselineByNode?.[nodeId],
          error: res?.error
            ? formatUserError(res.error)
            : "获取全局权限基线失败",
        };
      }
      if (!state.permissionsBaselineByNode) {
        state.permissionsBaselineByNode = {};
      }
      state.permissionsBaselineByNode[nodeId] = res.data.baseline;
      emit();
      return {
        ok: true,
        baseline: res.data.baseline,
        supported: res.data.supported !== false,
      };
    },
    async savePermissionsBaseline(nodeId, baseline) {
      if (!api.runtime?.permissionsSave) {
        return { ok: false, error: "当前宿主暂不支持保存全局权限基线" };
      }
      const res = await safeInvoke(() =>
        api.runtime?.permissionsSave?.({ nodeId, baseline }),
      );
      if (!res?.ok || !res.data?.baseline) {
        return {
          ok: false,
          error: res?.error
            ? formatUserError(res.error)
            : "保存全局权限基线失败",
        };
      }
      if (!state.permissionsBaselineByNode) {
        state.permissionsBaselineByNode = {};
      }
      state.permissionsBaselineByNode[nodeId] = res.data.baseline;
      emit();
      return { ok: true, baseline: res.data.baseline };
    },
    async getEnvSettings(nodeId, cwd) {
      if (!api.runtime?.envSettingsGet) {
        return {
          ok: true,
          data: state.envSettingsByNode?.[nodeId],
          supported: false,
        };
      }
      const res = await safeInvoke(() =>
        api.runtime?.envSettingsGet?.({
          nodeId,
          ...(cwd ? { cwd } : {}),
        }),
      );
      if (!res?.ok || !res.data) {
        return {
          ok: false,
          data: state.envSettingsByNode?.[nodeId],
          error: res?.error ? formatUserError(res.error) : "获取环境设置失败",
        };
      }
      if (!state.envSettingsByNode) state.envSettingsByNode = {};
      const { supported, ...envData } = res.data;
      state.envSettingsByNode[nodeId] = envData;
      emit();
      return {
        ok: true,
        data: envData,
        supported: supported !== false,
      };
    },
    async saveEnvSettings(nodeId, patch, cwd) {
      if (!api.runtime?.envSettingsSave) {
        return { ok: false, error: "当前宿主暂不支持保存环境设置" };
      }
      const res = await safeInvoke(() =>
        api.runtime?.envSettingsSave?.({
          nodeId,
          patch,
          ...(patch.shell !== undefined ? { shell: patch.shell } : {}),
          ...(patch.direnv !== undefined ? { direnv: patch.direnv } : {}),
          ...(cwd ? { cwd } : {}),
        }),
      );
      if (!res?.ok || !res.data) {
        return {
          ok: false,
          error: res?.error ? formatUserError(res.error) : "保存环境设置失败",
        };
      }
      if (!state.envSettingsByNode) state.envSettingsByNode = {};
      state.envSettingsByNode[nodeId] = res.data;
      emit();
      return { ok: true, data: res.data };
    },
    async listSessionGrants(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId);
      const nodeId = target?.hostId || nodeIdFor(sessionId);
      if (!nodeId || !api.runtime?.sessionGrantsList) {
        return {
          ok: true,
          grants: target?.sessionGrants ? [...target.sessionGrants] : [],
          supported: false,
        };
      }
      const res = await safeInvoke(() =>
        api.runtime?.sessionGrantsList?.({ nodeId, sessionId }),
      );
      if (!res?.ok || !res.data || !Array.isArray(res.data.grants)) {
        return {
          ok: false,
          grants: target?.sessionGrants ? [...target.sessionGrants] : [],
          error: res?.error
            ? formatUserError(res.error)
            : "获取会话临时授权失败",
        };
      }
      if (target) {
        target.sessionGrants = res.data.grants.map((g) => ({ ...g }));
        emit();
      }
      return {
        ok: true,
        grants: res.data.grants.map((g) => ({ ...g })),
        supported: res.data.supported !== false,
      };
    },
    async revokeSessionGrant(sessionId, grantId) {
      const target = state.sessions.find((s) => s.id === sessionId);
      const nodeId = target?.hostId || nodeIdFor(sessionId);
      if (!nodeId || !api.runtime?.sessionGrantRevoke) {
        return {
          ok: false,
          grants: target?.sessionGrants ? [...target.sessionGrants] : [],
          error: "当前宿主暂不支持撤销临时授权",
        };
      }
      const prevGrants = target?.sessionGrants
        ? target.sessionGrants.map((g) => ({ ...g }))
        : undefined;
      if (target && prevGrants) {
        target.sessionGrants = grantId
          ? prevGrants.filter((g) => g.id !== grantId)
          : [];
        emit();
      }
      const res = await safeInvoke(() =>
        api.runtime?.sessionGrantRevoke?.({
          nodeId,
          sessionId,
          ...(grantId ? { grantId } : {}),
        }),
      );
      if (!res?.ok || !res.data) {
        if (target && prevGrants !== undefined) {
          target.sessionGrants = prevGrants;
          emit();
        }
        return {
          ok: false,
          grants: prevGrants ?? [],
          error: res?.error
            ? formatUserError(res.error)
            : "撤销会话临时授权失败",
        };
      }
      if (target) {
        target.sessionGrants = res.data.grants.map((g) => ({ ...g }));
        emit();
      }
      return {
        ok: true,
        revoked: res.data.revoked,
        grants: res.data.grants.map((g) => ({ ...g })),
      };
    },
    async answerQuestion(id, answer) {
      return await bridge.respondQuestion(id, answer);
    },
    async respondElicitation(itemId, reply, target) {
      const explicitSid = target?.sessionId?.trim() || undefined;
      const explicitNodeId = target?.nodeId?.trim() || undefined;
      const matched = explicitSid
        ? state.pendingQuestionsBySession[explicitSid]?.id === itemId
          ? state.pendingQuestionsBySession[explicitSid]
          : Object.values(state.pendingQuestionsBySession).find(
              (q) => q.id === itemId && q.sessionId === explicitSid,
            )
        : Object.values(state.pendingQuestionsBySession).find(
            (q) => q.id === itemId,
          );
      const sid = explicitSid ?? matched?.sessionId ?? state.activeSessionId;
      const nodeId = explicitNodeId ?? (sid ? nodeIdFor(sid) : undefined);
      if (!sid || !nodeId) return false;

      const prevQuestion = state.pendingQuestionsBySession[sid];
      const targetSession = state.sessions.find((s) => s.id === sid);
      const prevStatus = targetSession?.status;

      if (prevQuestion?.id === itemId) {
        delete state.pendingQuestionsBySession[sid];
      }
      abortingSessions.delete(sid);
      if (targetSession && targetSession.status === "question") {
        const nextStatus = state.pendingApprovalsBySession[sid]
          ? "approval"
          : "running";
        targetSession.status = nextStatus;
        if (nextStatus === "running") {
          optimisticRunningUntil.set(sid, Date.now() + 8_000);
        }
      }
      emit();

      const res: ElectronIpcResult<unknown> | undefined = api.runtime
        ?.sessionQuestion
        ? await safeInvoke(() =>
            api.runtime?.sessionQuestion?.({
              nodeId,
              sessionId: sid,
              requestId: itemId,
              action: reply.action,
              ...(reply.content !== undefined ? { content: reply.content } : {}),
            }),
          )
        : undefined;

      if (!res?.ok) {
        if (prevQuestion && !state.pendingQuestionsBySession[sid]) {
          state.pendingQuestionsBySession[sid] = prevQuestion;
        }
        if (
          targetSession &&
          prevStatus !== undefined &&
          targetSession.status !== "archived"
        ) {
          targetSession.status = prevStatus;
        }
        optimisticRunningUntil.delete(sid);
        recordError(res, "提交交互回复失败", {
          scope: "action",
          hostId: nodeId,
          sessionId: sid,
        });
        return false;
      }
      if (runtimeRegistry.adapterForSession(sid, targetSession).id !== "dsh") {
        acpPoller.startPolling(nodeId, sid);
      }
      return true;
    },
    async respondQuestion(itemId, answer, target) {
      const explicitSid = target?.sessionId?.trim() || undefined;
      const explicitNodeId = target?.nodeId?.trim() || undefined;
      const matched = explicitSid
        ? state.pendingQuestionsBySession[explicitSid]?.id === itemId
          ? state.pendingQuestionsBySession[explicitSid]
          : Object.values(state.pendingQuestionsBySession).find(
              (q) => q.id === itemId && q.sessionId === explicitSid,
            )
        : Object.values(state.pendingQuestionsBySession).find(
            (q) => q.id === itemId,
          );
      const sid = explicitSid ?? matched?.sessionId ?? state.activeSessionId;
      const nodeId = explicitNodeId ?? (sid ? nodeIdFor(sid) : undefined);
      if (
        (matched &&
          (matched.source === "acp" ||
            matched.mode === "form" ||
            matched.mode === "url" ||
            (matched.acpFieldMap && matched.acpFieldMap.length > 0))) ||
        (!matched && sid && isAcpSessionId(sid) && api.runtime?.sessionQuestion)
      ) {
        const content = buildAcpElicitationChoiceContent({
          question: matched,
          answers: target?.answers,
          fallbackAnswerText: answer,
        });
        return await bridge.respondElicitation!(
          itemId,
          {
            action: "accept",
            content,
          },
          {
            ...(sid ? { sessionId: sid } : {}),
            ...(nodeId ? { nodeId } : {}),
          },
        );
      }
      if (!sid || !nodeId) return false;

      const prevQuestion = state.pendingQuestionsBySession[sid];
      const targetSession = state.sessions.find((s) => s.id === sid);
      const prevStatus = targetSession?.status;

      // Optimistically dismiss question card and resume running (or remaining approval) immediately
      if (prevQuestion?.id === itemId) {
        delete state.pendingQuestionsBySession[sid];
      }
      abortingSessions.delete(sid);
      if (targetSession && targetSession.status === "question") {
        const nextStatus = state.pendingApprovalsBySession[sid]
          ? "approval"
          : "running";
        targetSession.status = nextStatus;
        if (nextStatus === "running") {
          optimisticRunningUntil.set(sid, Date.now() + 8_000);
        }
      }
      emit();

      const res = await safeInvoke(() =>
        api.attention?.respondQuestion({
          nodeId,
          sessionId: sid,
          questionId: itemId,
          answer,
        }),
      );
      if (!res?.ok) {
        if (prevQuestion && !state.pendingQuestionsBySession[sid]) {
          state.pendingQuestionsBySession[sid] = prevQuestion;
        }
        if (
          targetSession &&
          prevStatus !== undefined &&
          targetSession.status !== "archived"
        ) {
          targetSession.status = prevStatus;
        }
        optimisticRunningUntil.delete(sid);
        recordError(res, "提交问题回答失败", {
          scope: "action",
          hostId: nodeId,
          sessionId: sid,
        });
        return false;
      }
      return true;
    },
    async setSessionConfigOption(sessionId, configId, value) {
      const target =
        state.draftSession?.id === sessionId
          ? state.draftSession
          : state.sessions.find((s) => s.id === sessionId);
      if (!target) {
        return { ok: false, error: "未找到对应会话" };
      }
      const prevOptions = target.configOptions
        ? [...target.configOptions]
        : undefined;
      if (prevOptions) {
        target.configOptions = prevOptions.map((opt) =>
          opt.id === configId ? { ...opt, currentValue: value } : opt,
        );
        emit();
      }
      if (target.isDraft) {
        return { ok: true };
      }
      const nodeId = target.hostId || nodeIdFor(sessionId);
      if (!nodeId) {
        if (prevOptions !== undefined) {
          target.configOptions = prevOptions;
          emit();
        }
        return { ok: false, error: "节点不可用" };
      }
      const res: ElectronIpcResult<unknown> | undefined = api.runtime
        ?.sessionConfig
        ? await safeInvoke(() =>
            api.runtime?.sessionConfig?.({
              nodeId,
              sessionId,
              configId,
              value,
            }),
          )
        : undefined;
      if (!res?.ok) {
        target.configOptions = prevOptions;
        emit();
        const message = res?.error
          ? formatUserError(res.error)
          : "更新会话选项失败";
        return { ok: false, error: message };
      }
      if (
        res.data &&
        typeof res.data === "object" &&
        !Array.isArray(res.data)
      ) {
        const rawOpts = (res.data as Record<string, unknown>).configOptions;
        const normalized = normalizeAcpConfigOptions(rawOpts);
        if (normalized !== undefined) {
          target.configOptions = normalized;
          emit();
        }
      }
      return { ok: true };
    },
    async listSessionArtifacts(sessionId) {
      const target =
        state.draftSession?.id === sessionId
          ? state.draftSession
          : state.sessions.find((s) => s.id === sessionId);
      if (!target || target.isDraft || sessionId.startsWith("draft:")) {
        return target?.artifacts ? target.artifacts.map((a) => ({ ...a })) : [];
      }
      const nodeId = target.hostId || nodeIdFor(sessionId);
      if (!nodeId || !api.runtime?.sessionArtifactsList) {
        return target.artifacts ? target.artifacts.map((a) => ({ ...a })) : [];
      }
      const res = await safeInvoke(() =>
        api.runtime?.sessionArtifactsList?.({ nodeId, sessionId }),
      );
      if (res?.ok && res.data && Array.isArray(res.data.artifacts)) {
        const nextArtifacts = res.data.artifacts.map((a) => ({ ...a }));
        target.artifacts = nextArtifacts;
        target.artifactCount = nextArtifacts.length;
        emit();
        return nextArtifacts.map((a) => ({ ...a }));
      }
      return target.artifacts ? target.artifacts.map((a) => ({ ...a })) : [];
    },
    async readSessionArtifact(sessionId, query) {
      const target =
        state.draftSession?.id === sessionId
          ? state.draftSession
          : state.sessions.find((s) => s.id === sessionId);
      if (!target || target.isDraft || sessionId.startsWith("draft:")) {
        return null;
      }
      const nodeId = target.hostId || nodeIdFor(sessionId);
      if (!nodeId || !api.runtime?.sessionArtifactRead) {
        return null;
      }
      const res = await safeInvoke(() =>
        api.runtime?.sessionArtifactRead?.({
          nodeId,
          sessionId,
          ...(query.artifactId ? { artifactId: query.artifactId } : {}),
          ...(query.relativePath ? { relativePath: query.relativePath } : {}),
        }),
      );
      if (!res?.ok) {
        if (res?.code === "ARTIFACT_TOO_LARGE" || res?.code === "PAYLOAD_TOO_LARGE") {
          throw new Error(
            res.error?.trim() || "产物文件体积超出预览上限，无法直接读取",
          );
        }
        const msg = res?.error?.trim()
          ? formatUserError(res.error)
          : "读取产物文档失败";
        throw new Error(msg);
      }
      return res.data?.content ?? null;
    },
    markArtifactsRead(sessionId) {
      const target = state.sessions.find((s) => s.id === sessionId);
      if (target && target.hasUnreadArtifacts) {
        target.hasUnreadArtifacts = false;
        emit();
      }
    },
    async openExternalUrl(url) {
      const check = sanitizeExternalElicitationUrl(url);
      if (!check.safe || !check.url) {
        return { ok: false, error: check.reason ?? "不安全的外部链接" };
      }
      if (api.view?.openExternal) {
        const res = await safeInvoke(() =>
          api.view?.openExternal?.({ url: check.url! }),
        );
        if (res?.ok) return { ok: true };
        return {
          ok: false,
          error: res?.error ? formatUserError(res.error) : "无法打开外部链接",
        };
      }
      if (typeof window !== "undefined" && typeof window.open === "function") {
        window.open(check.url, "_blank", "noopener,noreferrer");
        return { ok: true };
      }
      return { ok: false, error: "当前环境不支持打开外部浏览器" };
    },
    exportMarkdown(sessionId) {
      return formatSessionMarkdown(state, sessionId);
    },
    async ensureSessionMessagesLoaded(sessionId) {
      if (!sessionId || sessionId.startsWith("draft:")) return;
      const existingTarget = state.sessions.find((s) => s.id === sessionId);
      const isBusy = Boolean(
        existingTarget &&
          !existingTarget.archived &&
          isBusySessionStatus(existingTarget.status),
      );
      if (
        hasRealSessionMessages(sessionId) &&
        (!isBusy || acpPoller.isPolling?.(sessionId))
      ) {
        return;
      }
      const existingFlight = backgroundHydrationInFlight.get(sessionId);
      if (existingFlight) {
        await existingFlight;
        return;
      }

      const task = (async (): Promise<void> => {
        const target = state.sessions.find((s) => s.id === sessionId);
        const nodeId = target?.hostId || nodeIdFor(sessionId);
        if (!nodeId) return;
        const host = state.hosts.find((h) => h.id === nodeId);
        if (host && (host.status === "offline" || host.lifecycle === "hidden")) {
          return;
        }
        const targetBusy = Boolean(
          target && !target.archived && isBusySessionStatus(target.status),
        );

        const cached =
          sessionHistoryCache.getSync(nodeId, sessionId) ??
          (await sessionHistoryCache.get(nodeId, sessionId));
        if (cached && hydrateSessionFromCache(sessionId, cached)) {
          emit();
          if (!targetBusy && isCacheWatermarkFresh(cached, target)) {
            return;
          }
        }

        if (targetBusy && api.runtime?.sessionEvents) {
          const latestTarget = state.sessions.find((s) => s.id === sessionId);
          const stillBusy = Boolean(
            latestTarget &&
              !latestTarget.archived &&
              isBusySessionStatus(latestTarget.status),
          );
          const activeId = state.activeSessionId;
          const stillFocusedOrDescendant = Boolean(
            activeId &&
              !activeId.startsWith("draft:") &&
              (sessionId === activeId ||
                collectSubagentDescendantIds(state.sessions, activeId).includes(
                  sessionId,
                )),
          );
          if (
            !stillBusy ||
            !isHostOnlineAndVisible(nodeId) ||
            !stillFocusedOrDescendant
          ) {
            return;
          }
          if (cached && !acpPoller.isHydrated?.(sessionId)) {
            acpPoller.seedFromCache?.(sessionId, cached);
          }
          if (
            latestTarget?.origin === "subagent" &&
            sessionId !== state.activeSessionId
          ) {
            autoPolledSubagentIds.add(sessionId);
          }
          acpPoller.startPolling(nodeId, sessionId);
          return;
        }

        const isAcp =
          isAcpSessionId(sessionId) ||
          sessionId.startsWith("acp:") ||
          isAcpProvider(target?.provider);
        if (isAcp) {
          if (cached) {
            acpPoller.seedFromCache?.(sessionId, cached);
          }
          await acpPoller.pollOnce(nodeId, sessionId);
          return;
        }

        if (!api.chat?.history) return;
        const subagent: SubagentSessionRef | undefined =
          target?.origin === "subagent" &&
          target.parentSessionId &&
          target.subagentSource !== "metis-delegation"
            ? {
                parentSessionId: target.parentSessionId,
                mode: target.subagentMode ?? ("unknown" as const),
              }
            : undefined;
        const histRes = await safeInvoke(() =>
          api.chat?.history({
            nodeId,
            sessionId,
            limit: 2000,
            ...(subagent ? { subagent } : {}),
          }),
        );
        if (!histRes?.ok || histRes.data === undefined) return;

        const msgs = normalizeChatHistory(histRes.data);
        const rawAsOfSeq =
          typeof histRes.data === "object" &&
          histRes.data !== null &&
          !Array.isArray(histRes.data)
            ? typeof (histRes.data as Record<string, unknown>).asOfSeq === "number"
              ? ((histRes.data as Record<string, unknown>).asOfSeq as number)
              : typeof (histRes.data as Record<string, unknown>).lastSeq ===
                  "number"
                ? ((histRes.data as Record<string, unknown>).lastSeq as number)
                : undefined
            : undefined;
        const existing = state.messagesBySession[sessionId];
        if (!existing || existing.length === 0) {
          if (msgs.length > 0 || !existing) {
            state.messagesBySession[sessionId] = msgs;
            markMessagesDirty(sessionId);
          }
        } else if (msgs.length > 0) {
          state.messagesBySession[sessionId] = mergeSnapshotMessages(
            existing,
            msgs,
          );
          markMessagesDirty(sessionId);
        }
        if (!state.historyStatusBySession) state.historyStatusBySession = {};
        state.historyStatusBySession[sessionId] = "ready";
        persistDshSessionToCache(nodeId, sessionId, rawAsOfSeq);
        emit();
      })();

      backgroundHydrationInFlight.set(sessionId, task);
      try {
        await task;
      } finally {
        if (backgroundHydrationInFlight.get(sessionId) === task) {
          backgroundHydrationInFlight.delete(sessionId);
        }
      }
    },
    async getSessionAttachment(hostId, sessionId, attachment) {
      const cacheKey = `${hostId}:${sessionId}:${attachment.attachmentId}`;
      const cached = attachmentDataUrlCache.get(cacheKey);
      if (cached) {
        // Refresh LRU order
        attachmentDataUrlCache.delete(cacheKey);
        attachmentDataUrlCache.set(cacheKey, cached);
        return { dataUrl: cached };
      }
      const existingFlight = attachmentInFlight.get(cacheKey);
      if (existingFlight) return existingFlight;

      const task = (async (): Promise<{ dataUrl: string } | null> => {
        if (!api.sessions?.getAttachment) return null;
        const targetSession = state.sessions.find((s) => s.id === sessionId);
        const isAcp =
          isAcpSessionId(sessionId) ||
          sessionId.startsWith("acp:") ||
          isAcpProvider(targetSession?.provider);
        const res = await safeInvoke(() =>
          api.sessions?.getAttachment?.({
            nodeId: hostId,
            sessionId,
            engine: isAcp ? "acp" : "dsh",
            attachment,
          }),
        );
        if (!res?.ok || !res.data || typeof res.data.data !== "string") {
          return null;
        }
        const mediaType =
          res.data.attachment?.mediaType?.trim() ||
          attachment.mediaType ||
          "image/png";
        const dataUrl = buildSafeImageDataUrl(res.data.data, mediaType);
        if (!dataUrl) return null;
        if (attachmentDataUrlCache.size >= MAX_ATTACHMENT_CACHE_ENTRIES) {
          const oldest = attachmentDataUrlCache.keys().next().value;
          if (oldest !== undefined) attachmentDataUrlCache.delete(oldest);
        }
        attachmentDataUrlCache.set(cacheKey, dataUrl);
        return { dataUrl };
      })();

      attachmentInFlight.set(cacheKey, task);
      try {
        return await task;
      } finally {
        attachmentInFlight.delete(cacheKey);
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    isWorkStreamSupervised(nodeId: string): boolean {
      return Boolean(hostSubscriptions?.isWorkStreamActive(nodeId));
    },
    dispose() {
      disposeBridgeLifecycle();
    },
  };

  // Visibility-aware 5-minute resident quota keepalive + beforeunload flush for pending soft-deletes.
  const QUOTA_KEEPALIVE_INTERVAL_MS = 5 * 60 * 1000;
  const QUOTA_REFOCUS_STALE_MS = 3 * 60 * 1000;
  let quotaKeepaliveTimer: ReturnType<typeof setInterval> | undefined;
  let lastQuotaKeepaliveAtMs = Date.now();
  let bridgeDisposed = false;

  const triggerSilentOnlineHostQuotaRefresh = (): void => {
    if (bridgeDisposed) return;
    lastQuotaKeepaliveAtMs = Date.now();
    for (const host of state.hosts) {
      if (host.status !== "online" || host.lifecycle === "hidden") continue;
      void extra.refreshQuota?.(host.id, undefined, "auto")?.catch(() => {});
    }
  };

  const stopQuotaKeepaliveTimer = (): void => {
    if (quotaKeepaliveTimer !== undefined) {
      clearInterval(quotaKeepaliveTimer);
      quotaKeepaliveTimer = undefined;
    }
  };

  const startQuotaKeepaliveTimer = (): void => {
    if (bridgeDisposed || quotaKeepaliveTimer !== undefined) return;
    quotaKeepaliveTimer = setInterval(() => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        stopQuotaKeepaliveTimer();
        return;
      }
      triggerSilentOnlineHostQuotaRefresh();
    }, QUOTA_KEEPALIVE_INTERVAL_MS);
    quotaKeepaliveTimer.unref?.();
  };

  const handleVisibilityChange = (): void => {
    if (bridgeDisposed || typeof document === "undefined") return;
    if (document.visibilityState === "hidden") {
      stopQuotaKeepaliveTimer();
      acpPoller.onVisibilityChanged?.(true);
      hostSubscriptions?.onVisibilityChanged(true);
      return;
    }
    startQuotaKeepaliveTimer();
    acpPoller.onVisibilityChanged?.(false);
    hostSubscriptions?.onVisibilityChanged(false);
    if (Date.now() - lastQuotaKeepaliveAtMs > QUOTA_REFOCUS_STALE_MS) {
      triggerSilentOnlineHostQuotaRefresh();
    }
  };

  const handleBeforeUnload = (): void => {
    void sessionActions.flushPendingDeletes();
  };

  if (
    typeof document === "undefined" ||
    document.visibilityState !== "hidden"
  ) {
    startQuotaKeepaliveTimer();
  }
  if (
    typeof document !== "undefined" &&
    typeof document.addEventListener === "function"
  ) {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }
  if (
    typeof window !== "undefined" &&
    typeof window.addEventListener === "function"
  ) {
    window.addEventListener("beforeunload", handleBeforeUnload);
  }

  const disposeBridgeLifecycle = (): void => {
    if (bridgeDisposed) return;
    bridgeDisposed = true;
    stopQuotaKeepaliveTimer();
    acpPoller.dispose();
    hostSubscriptions?.dispose();
    prefetchScheduler.dispose();
    clearDelegationDiscoveryTimer();
    clearSnapshotGraceTimers();
    if (
      typeof document !== "undefined" &&
      typeof document.removeEventListener === "function"
    ) {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    }
    if (
      typeof window !== "undefined" &&
      typeof window.removeEventListener === "function"
    ) {
      window.removeEventListener("beforeunload", handleBeforeUnload);
    }
    void sessionActions.flushPendingDeletes();
  };

  return bridge;
}
