import {
  formatRelativeTime,
  parseSubagentCatalog,
  parseSubagentTiming,
} from "./dsh-normalizers";
import { safeInvoke, type ElectronDesktopApi } from "./electron-ipc-types";
import {
  isLikelyManagedWorktreePath,
  pathBaseName,
  resolveMainRepoRootFromGit,
  sameWorkspacePath,
} from "./path-utils";
import {
  findAcpModeConfigOption,
  mapAcpModeValue,
  normalizePermissionMode,
} from "./permission-modes";
import {
  applyHostTelemetryToTelemetry,
  applyHostUsageToTelemetry,
  applyMetisSessionEventsToDesktopState,
  resetAppliedSessionEventState,
} from "./runtime-events";
import type {
  DesktopSnapshot,
  ExternalEngineInfo,
  HostNode,
  ModelCatalogEntry,
  SessionItem,
  SessionTelemetry,
} from "./types";

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

export const isAcpProvider = (provider?: string): boolean =>
  Boolean(provider && provider.startsWith("acp:"));
export const acpDriverIdFromProvider = (provider: string): string =>
  provider.slice("acp:".length);
export const isAcpSessionId = (sessionId?: string | null): boolean =>
  Boolean(sessionId && sessionId.startsWith("acp-"));

const DEFAULT_ACTIVE_POLL_INTERVAL_MS = 250;
const DEFAULT_CHILD_WAIT_POLL_INTERVAL_MS = 1000;

function normalizeAcpSubagentMode(
  raw: unknown,
): "one-shot" | "continuable" | "unknown" | undefined {
  if (raw === "one-shot" || raw === "continuable" || raw === "unknown") {
    return raw;
  }
  return undefined;
}

function mapAcpStateToSessionStatus(
  rawState?: string,
  hasPendingPerms?: boolean,
  archived?: boolean,
): SessionItem["status"] {
  if (archived) return "archived";
  if (hasPendingPerms) return "approval";
  const lower = rawState?.trim().toLowerCase();
  if (
    lower === "running" ||
    lower === "active" ||
    lower === "in_progress" ||
    lower === "busy" ||
    lower === "alive"
  ) {
    return "running";
  }
  if (
    lower === "requires_action" ||
    lower === "waiting_permission" ||
    lower === "waiting_for_permission" ||
    lower === "approval" ||
    lower === "paused"
  ) {
    return "approval";
  }
  return "idle";
}

function extractAcpConfigModelAndEffort(configOptions: unknown): {
  readonly model?: string;
  readonly effort?: string;
} {
  if (!Array.isArray(configOptions)) return {};
  let model: string | undefined;
  let effort: string | undefined;
  for (const item of configOptions) {
    if (!isRec(item)) continue;
    const val = str(item.currentValue);
    if (!val) continue;
    const idLower = str(item.id)?.toLowerCase();
    const catLower = str(item.category)?.toLowerCase();
    if (!model && (idLower === "model" || catLower === "model")) {
      model = val;
    } else if (
      !effort &&
      (idLower === "thought_level" ||
        idLower === "thoughtlevel" ||
        idLower === "reasoning_effort" ||
        catLower === "thought_level" ||
        catLower === "reasoning")
    ) {
      effort = val;
    }
  }
  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

function applyRawLegacyUsage(
  telemetry: SessionTelemetry,
  rawUsage: unknown,
): boolean {
  if (!isRec(rawUsage)) return false;
  return applyHostUsageToTelemetry(telemetry, {
    contextUsedTokens: num(rawUsage.contextUsedTokens),
    contextWindowTokens: num(rawUsage.contextWindowTokens),
    inputTokens: num(rawUsage.inputTokens) ?? num(rawUsage.uncachedInputTokens),
    outputTokens: num(rawUsage.outputTokens),
    cacheReadTokens:
      num(rawUsage.cacheReadTokens) ?? num(rawUsage.cachedReadTokens),
    cacheWriteTokens:
      num(rawUsage.cacheWriteTokens) ?? num(rawUsage.cachedWriteTokens),
    cacheHitPct: num(rawUsage.cacheHitPct),
    systemTokens: num(rawUsage.systemTokens),
    toolsTokens: num(rawUsage.toolsTokens),
    messageTokens: num(rawUsage.messageTokens),
  });
}

function applyRawLegacyTelemetry(
  telemetry: SessionTelemetry,
  rawTelemetry: unknown,
): boolean {
  if (!isRec(rawTelemetry)) return false;
  let changed = applyHostTelemetryToTelemetry(telemetry, {
    tokPerSec:
      num(rawTelemetry.tokPerSec) ?? num(rawTelemetry.estimatedTokPerSec),
    ttftMs: num(rawTelemetry.ttftMs),
    llmMs: num(rawTelemetry.llmMs),
    toolMs: num(rawTelemetry.toolMs) ?? num(rawTelemetry.toolDurationMs),
    durationMs: num(rawTelemetry.durationMs) ?? num(rawTelemetry.totalMs),
    stopReason: str(rawTelemetry.stopReason),
  });
  if (isRec(rawTelemetry.usage)) {
    if (applyRawLegacyUsage(telemetry, rawTelemetry.usage)) {
      changed = true;
    }
  }
  return changed;
}

export function buildExternalModelEntries(
  engines: readonly ExternalEngineInfo[],
): ModelCatalogEntry[] {
  const entries: ModelCatalogEntry[] = [];
  for (const engine of engines) {
    if (!engine.enabled || engine.status !== "ready") continue;
    const provider = `acp:${engine.id}`;
    const models =
      engine.models && engine.models.length > 0
        ? engine.models
        : [{ id: "default", displayName: `${engine.displayName} (Default)` }];
    for (const m of models) {
      const efforts = m.efforts ?? [];
      entries.push({
        id: m.id,
        provider,
        providerName: engine.displayName,
        displayName: m.displayName,
        contextWindow: m.contextWindow,
        supportsTools: true,
        supportsVision: true,
        reasoning:
          efforts.length > 1
            ? {
                kind: "levels",
                levels: efforts.map((e) => ({ id: e.id, label: e.label })),
                ...(m.defaultEffort ? { defaultLevel: m.defaultEffort } : {}),
              }
            : { kind: "none" },
        configured: true,
      });
    }
  }
  return entries;
}

export function normalizeAcpSessionSummary(
  raw: unknown,
  host: HostNode,
): SessionItem | null {
  if (!isRec(raw)) return null;
  const id = str(raw.sessionId);
  const driverId =
    str(raw.driverId) ??
    str(raw.engineId)?.replace(/^acp:/u, "").trim();
  if (!id || !driverId) return null;
  const cwd = str(raw.cwd) ?? "";
  const matchedHostWs = cwd
    ? host.workspaceEntries?.find((e) => sameWorkspacePath(e.cwd, cwd))
    : undefined;
  const isWorktree =
    raw.isWorktree === true || matchedHostWs?.isWorktree === true
      ? true
      : undefined;
  const rawRepoRoot = str(raw.repoRoot);
  const rawMainRepoRoot = str(raw.mainRepoRoot);
  const mainRepoRoot = isWorktree
    ? resolveMainRepoRootFromGit(
        {
          cwd,
          isWorktree: true,
          repoRoot: rawRepoRoot,
          mainRepoRoot: rawMainRepoRoot,
        },
        matchedHostWs?.mainRepoRoot,
      )
    : (rawMainRepoRoot ?? rawRepoRoot);
  const repoRoot = isWorktree ? mainRepoRoot : rawRepoRoot;
  const isManagedWorktree = isWorktree
    ? matchedHostWs?.isManagedWorktree ||
      isLikelyManagedWorktreePath(cwd) ||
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
  const project =
    isWorktree && mainRepoRoot
      ? mainHostWs?.project ||
        pathBaseName(mainRepoRoot) ||
        pathBaseName(cwd) ||
        cwd ||
        "workspace"
      : (!matchedHostWs?.isWorktree && matchedHostWs?.project) ||
        pathBaseName(cwd) ||
        cwd ||
        "workspace";
  const archived = raw.archived === true;
  const archivedAtMs = num(raw.archivedAtMs);
  const cwdExists =
    typeof raw.cwdExists === "boolean"
      ? raw.cwdExists
      : matchedHostWs?.pathExists;
  const updatedAtMs = num(raw.lastActivityMs) ?? num(raw.createdAtMs);
  const engineLabel =
    str(raw.driverName) ?? str(raw.engineDisplayName) ?? driverId;
  const branch = str(raw.branch) ?? "";
  const rawState = str(raw.state);
  const pendingPerms = Array.isArray(raw.pendingPermissions)
    ? raw.pendingPermissions
    : [];
  const status = mapAcpStateToSessionStatus(
    rawState,
    pendingPerms.length > 0,
    archived,
  );

  const origin: SessionItem["origin"] =
    raw.origin === "subagent" ? "subagent" : undefined;
  const parentSessionId = str(raw.parentSessionId);
  const subagentMode =
    normalizeAcpSubagentMode(raw.subagentMode) ??
    (origin === "subagent" ? "one-shot" : undefined);
  const subagentLabel = str(raw.subagentLabel);
  const subagentName = str(raw.subagentName);
  const subagentCanCancel =
    typeof raw.subagentCanCancel === "boolean"
      ? raw.subagentCanCancel
      : undefined;
  const subagentTiming = parseSubagentTiming(raw.subagentTiming);
  const subagentChildren = parseSubagentCatalog(raw.subagentChildren);
  const explicitTitle = str(raw.title);
  const title =
    origin === "subagent"
      ? explicitTitle || subagentLabel || subagentName || "Subagent"
      : (explicitTitle ?? `${driverId} 会话`);

  const configOptions = Array.isArray(raw.configOptions)
    ? raw.configOptions
    : [];
  const configMeta = extractAcpConfigModelAndEffort(configOptions);
  const modeOpt = findAcpModeConfigOption(configOptions);
  const permissionPreset =
    normalizePermissionMode(raw.permissionMode) ??
    mapAcpModeValue(
      (modeOpt ? str(modeOpt.currentValue) : undefined) ?? str(raw.mode),
    );
  const model = configMeta.model ?? str(raw.model);
  const effort = configMeta.effort ?? str(raw.effort) ?? str(raw.thoughtLevel);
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
  applyRawLegacyTelemetry(telemetry, raw.lastTelemetry);
  applyRawLegacyUsage(telemetry, raw.usage);

  return {
    id,
    title,
    hostId: host.id,
    hostName: host.name,
    isRemote: !host.isLocal,
    project,
    cwd,
    branch,
    ...(isWorktree !== undefined ? { isWorktree } : {}),
    ...(isManagedWorktree !== undefined ? { isManagedWorktree } : {}),
    ...(repoRoot ? { repoRoot } : {}),
    ...(mainRepoRoot ? { mainRepoRoot } : {}),
    ...(origin ? { origin } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(subagentMode ? { subagentMode } : {}),
    ...(subagentLabel ? { subagentLabel } : {}),
    ...(subagentName ? { subagentName } : {}),
    ...(subagentCanCancel !== undefined ? { subagentCanCancel } : {}),
    ...(subagentTiming ? { subagentTiming } : {}),
    ...(subagentChildren ? { subagentChildren } : {}),
    status,
    unread: false,
    pinned: false,
    archived,
    updatedLabel: formatRelativeTime(updatedAtMs ?? Date.now()),
    ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
    ...(archived && archivedAtMs !== undefined ? { archivedAtMs } : {}),
    ...(cwdExists !== undefined ? { cwdExists } : {}),
    engineLabel,
    provider: `acp:${driverId}`,
    model,
    effort,
    ...(permissionPreset ? { permissionPreset } : {}),
    telemetry,
  };
}

export interface AcpPollerDeps {
  readonly api: ElectronDesktopApi;
  readonly state: DesktopSnapshot;
  readonly emit: () => void;
  readonly onGitRefresh?: (
    hostId: string,
    cwd: string,
    sessionId?: string,
  ) => void;
  readonly onCommandsChanged?: (nodeId: string, sessionId: string) => void;
  readonly activePollIntervalMs?: number;
  readonly childWaitPollIntervalMs?: number;
  readonly now?: () => number;
}

export interface AcpSessionPoller {
  startPolling(nodeId: string, sessionId: string): void;
  stopPolling(sessionId: string): void;
  pollOnce(nodeId: string, sessionId: string): Promise<void>;
  hydrateIfNeeded?(nodeId: string, sessionId: string): Promise<void>;
  isHydrated?(sessionId: string): boolean;
  isPolling?(sessionId: string): boolean;
  resolvePermissionOptionId(
    requestId: string,
    decision: "allow_once" | "allow_session" | "deny",
  ): string | undefined;
  clearPermissionOptions?(requestId: string): void;
  dispose(): void;
}

/**
 * Unified session event feed poller backed by `api.runtime.sessionEvents`
 * (`GET /api/metis/sessions/events`) and `applyMetisSessionEventsToDesktopState`.
 *
 * Preserves active polling (`activePollIntervalMs`), background child-subagent
 * watch polling (`childWaitPollIntervalMs`), cursor regression recovery, and
 * clean stop/abort semantics.
 */
export function createAcpSessionPoller(deps: AcpPollerDeps): AcpSessionPoller {
  const { api, state, emit, onGitRefresh, onCommandsChanged } = deps;
  const now = deps.now ?? (() => Date.now());
  const activePollMs =
    deps.activePollIntervalMs ?? DEFAULT_ACTIVE_POLL_INTERVAL_MS;
  const childWaitPollMs =
    deps.childWaitPollIntervalMs ?? DEFAULT_CHILD_WAIT_POLL_INTERVAL_MS;
  const lastSeqBySession = new Map<string, number>();
  const hydratedSessions = new Set<string>();
  const inFlightPolls = new Map<string, Promise<void>>();
  const timers = new Map<string, ReturnType<typeof setInterval>>();
  const timerIntervals = new Map<string, number>();
  const pollGeneration = new Map<string, number>();
  const permOptionsByRequest = new Map<
    string,
    ReadonlyArray<{ readonly optionId: string; readonly kind?: string }>
  >();

  const hasActiveSubagentChildren = (parentId: string): boolean =>
    state.sessions.some(
      (child) =>
        child.parentSessionId === parentId &&
        !child.archived &&
        (child.status === "running" ||
          child.status === "approval" ||
          child.status === "question"),
    );

  const scheduleTimer = (
    nodeId: string,
    sessionId: string,
    intervalMs: number,
  ): void => {
    if (
      timers.has(sessionId) &&
      timerIntervals.get(sessionId) === intervalMs
    ) {
      return;
    }
    const existingTimer = timers.get(sessionId);
    if (existingTimer) {
      clearInterval(existingTimer);
    }
    const timer = setInterval(() => {
      void pollOnce(nodeId, sessionId);
    }, intervalMs);
    timers.set(sessionId, timer);
    timerIntervals.set(sessionId, intervalMs);
  };

  const pollOnceInternal = async (
    nodeId: string,
    sessionId: string,
    forceFullReplay = false,
  ): Promise<void> => {
    if (!api.runtime?.sessionEvents) return;
    const gen = pollGeneration.get(sessionId) ?? 0;
    const sinceSeq = forceFullReplay ? 0 : (lastSeqBySession.get(sessionId) ?? 0);
    const res = await safeInvoke(() =>
      api.runtime?.sessionEvents({ nodeId, sessionId, sinceSeq }),
    );
    if ((pollGeneration.get(sessionId) ?? 0) !== gen) return;
    if (!res?.ok || !res.data) return;

    const response = res.data;
    const serverLastSeq =
      typeof response.lastSeq === "number" && Number.isFinite(response.lastSeq)
        ? response.lastSeq
        : typeof response.session?.lastSeq === "number" &&
            Number.isFinite(response.session.lastSeq)
          ? response.session.lastSeq
          : undefined;
    const serverTruncated = response.truncated === true;
    const cursorRegressed =
      !forceFullReplay &&
      sinceSeq > 0 &&
      serverLastSeq !== undefined &&
      serverLastSeq < sinceSeq;

    // If the server's lastSeq regressed without signaling truncation,
    // immediately perform one full replay from seq 0 so history stays intact.
    if (cursorRegressed && !serverTruncated) {
      lastSeqBySession.set(sessionId, 0);
      resetAppliedSessionEventState(state, sessionId);
      await pollOnceInternal(nodeId, sessionId, true);
      return;
    }

    const existingList = state.messagesBySession[sessionId];
    const hasOnlyOptimisticBeforeInitialHydrate =
      sinceSeq === 0 &&
      !hydratedSessions.has(sessionId) &&
      Boolean(
        existingList &&
          existingList.length > 0 &&
          existingList.every((m) => m.role === "user" && m.id.startsWith("u-")),
      );
    const forceCleanRebuild =
      forceFullReplay || hasOnlyOptimisticBeforeInitialHydrate;

    const applied = applyMetisSessionEventsToDesktopState(
      state,
      nodeId,
      response,
      {
        now,
        onGitRefresh,
        onCommandsChanged,
        forceCleanRebuild,
        onPermissionOptions: (requestId, options) => {
          permOptionsByRequest.set(
            requestId,
            options.map((o) => ({
              optionId: o.optionId,
              ...(o.kind ? { kind: o.kind } : {}),
            })),
          );
        },
        onPermissionCleared: (requestId) => {
          permOptionsByRequest.delete(requestId);
        },
      },
    );

    const maxEventSeq = response.events.reduce(
      (max, ev) => (ev.seq > max ? ev.seq : max),
      0,
    );
    const nextSeq = serverTruncated
      ? Math.max(applied.lastSeq, maxEventSeq)
      : Math.max(
          lastSeqBySession.get(sessionId) ?? 0,
          applied.lastSeq,
          maxEventSeq,
        );
    lastSeqBySession.set(sessionId, nextSeq);
    hydratedSessions.add(sessionId);

    const currentSess = state.sessions.find((s) => s.id === sessionId);
    const isArchivedNow = Boolean(
      currentSess?.archived || response.session?.archived === true,
    );
    const effectiveState = response.state ?? response.session?.state;
    const activeChildren =
      !isArchivedNow && hasActiveSubagentChildren(sessionId);
    const selfActive =
      !isArchivedNow &&
      (currentSess
        ? currentSess.status === "running" ||
          currentSess.status === "approval" ||
          currentSess.status === "question"
        : effectiveState === "running" ||
          effectiveState === "approval" ||
          effectiveState === "question");

    if (isArchivedNow) {
      if (timers.has(sessionId)) stopPolling(sessionId);
    } else if (selfActive) {
      if (timers.has(sessionId)) {
        scheduleTimer(nodeId, sessionId, activePollMs);
      }
    } else if (activeChildren) {
      scheduleTimer(nodeId, sessionId, childWaitPollMs);
    } else if (timers.has(sessionId)) {
      stopPolling(sessionId);
    }

    if (applied.changed) emit();
  };

  const pollOnce = async (nodeId: string, sessionId: string): Promise<void> => {
    const existingFlight = inFlightPolls.get(sessionId);
    if (existingFlight) {
      await existingFlight;
      return;
    }
    const task = pollOnceInternal(nodeId, sessionId, false).finally(() => {
      if (inFlightPolls.get(sessionId) === task) {
        inFlightPolls.delete(sessionId);
      }
    });
    inFlightPolls.set(sessionId, task);
    await task;
  };

  const hydrateIfNeeded = async (
    nodeId: string,
    sessionId: string,
  ): Promise<void> => {
    if (hydratedSessions.has(sessionId)) return;
    await pollOnce(nodeId, sessionId);
  };

  const isHydrated = (sessionId: string): boolean =>
    hydratedSessions.has(sessionId);

  const stopPolling = (sessionId: string): void => {
    pollGeneration.set(sessionId, (pollGeneration.get(sessionId) ?? 0) + 1);
    inFlightPolls.delete(sessionId);
    const t = timers.get(sessionId);
    if (t) {
      clearInterval(t);
      timers.delete(sessionId);
    }
    timerIntervals.delete(sessionId);
  };

  const startPolling = (nodeId: string, sessionId: string): void => {
    const sess = state.sessions.find((s) => s.id === sessionId);
    const selfActive =
      !sess ||
      sess.status === "running" ||
      sess.status === "approval" ||
      sess.status === "question";
    const intervalMs =
      !selfActive && hasActiveSubagentChildren(sessionId)
        ? childWaitPollMs
        : activePollMs;
    scheduleTimer(nodeId, sessionId, intervalMs);
    if (!inFlightPolls.has(sessionId)) {
      void pollOnce(nodeId, sessionId);
    }
  };

  const isPolling = (sessionId: string): boolean => timers.has(sessionId);

  const resolvePermissionOptionId = (
    requestId: string,
    decision: "allow_once" | "allow_session" | "deny",
  ): string | undefined => {
    const opts = permOptionsByRequest.get(requestId);
    if (!opts || opts.length === 0) return undefined;
    if (decision === "deny") {
      return opts.find((o) => /reject|deny/i.test(o.kind ?? o.optionId))
        ?.optionId;
    }
    // "Allow for this session" is recorded by Metis Server itself. Always
    // return a one-shot engine option when available so the engine keeps
    // routing future requests through Metis (and mode changes stay effective).
    return (
      opts.find((o) => /allow_once|once/i.test(o.kind ?? o.optionId))
        ?.optionId ??
      opts.find((o) => /allow/i.test(o.kind ?? o.optionId))?.optionId ??
      opts[0]?.optionId
    );
  };

  const clearPermissionOptions = (requestId: string): void => {
    permOptionsByRequest.delete(requestId);
  };

  return {
    startPolling,
    stopPolling,
    pollOnce,
    hydrateIfNeeded,
    isHydrated,
    isPolling,
    resolvePermissionOptionId,
    clearPermissionOptions,
    dispose() {
      for (const sid of timers.keys()) {
        pollGeneration.set(sid, (pollGeneration.get(sid) ?? 0) + 1);
      }
      for (const t of timers.values()) clearInterval(t);
      timers.clear();
      timerIntervals.clear();
      inFlightPolls.clear();
      hydratedSessions.clear();
      permOptionsByRequest.clear();
    },
  };
}
