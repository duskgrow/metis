import { normalizeChatHistory } from "./dsh-event-normalizers";
import { isAcpProvider, isAcpSessionId } from "./electron-acp";
import { buildInitialLiveSnapshot } from "./electron-hydrate";
import { safeInvoke, type ElectronDesktopApi } from "./electron-ipc-types";
import { sameWorkspacePath } from "./path-utils";
import {
  applyMetisSessionEventsToDesktopState,
  seedAppliedSessionEventSeq,
} from "./runtime-events";
import {
  buildSessionHistoryCacheEntry,
  isCacheWatermarkFresh,
  shouldInvalidateCachedHistory,
  type SessionHistoryCacheAdapter,
  type SessionHistoryCacheEntry,
} from "./session-history-cache";
import type { DesktopSnapshot, SessionItem } from "./types";

export const DEFAULT_PREFETCH_MAX_CANDIDATES_PER_HOST = 6;
export const DEFAULT_PREFETCH_SPACING_MS = 200;
export const DEFAULT_PREFETCH_COOLDOWN_MS = 1_500;
export const DEFAULT_PREFETCH_MAX_DSH_MESSAGES = 2_000;

export interface SessionPrefetchCompletionInfo {
  readonly hostId: string;
  readonly sessionId: string;
  readonly protocol: "dsh" | "acp";
  readonly messageCount: number;
}

export interface SessionPrefetchSchedulerDeps {
  readonly api: ElectronDesktopApi;
  readonly state: DesktopSnapshot;
  readonly cache: SessionHistoryCacheAdapter;
  readonly maxCandidatesPerHost?: number;
  readonly spacingMs?: number;
  readonly cooldownMs?: number;
  readonly maxDshMessages?: number;
  readonly enabled?: boolean;
  readonly now?: () => number;
  readonly schedule?: (fn: () => void, delayMs: number) => unknown;
  readonly cancel?: (handle: unknown) => void;
  readonly onPrefetchComplete?: (info: SessionPrefetchCompletionInfo) => void;
}

export interface SessionPrefetchStats {
  readonly running: boolean;
  readonly paused: boolean;
  readonly inFlightKey: string | null;
  readonly pendingHosts: readonly string[];
  readonly preemptCount: number;
}

export interface SessionPrefetchScheduler {
  scheduleHost(hostId: string): void;
  scheduleAllEligible(): void;
  preempt(reason: string): void;
  pause(): void;
  resume(): void;
  clearHost(hostId: string): void;
  dispose(): void;
  getStats(): SessionPrefetchStats;
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function finiteNum(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function defaultSchedule(fn: () => void, delayMs: number): unknown {
  const handle = setTimeout(fn, Math.max(0, delayMs));
  if (typeof handle === "object" && handle !== null && "unref" in handle) {
    (handle as { unref?: () => void }).unref?.();
  }
  return handle;
}

function defaultCancel(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}

function sessionKey(hostId: string, sessionId: string): string {
  return `${hostId}\0${sessionId}`;
}

function sessionWatermarkSignature(session: SessionItem): string {
  return `${session.status}|${session.lastSeq ?? ""}|${session.asOfSeq ?? ""}|${session.updatedAtMs ?? ""}`;
}

function isAcpSession(session: SessionItem): boolean {
  return (
    isAcpSessionId(session.id) ||
    session.id.startsWith("acp:") ||
    isAcpProvider(session.provider)
  );
}

function sessionMatchesActiveWorkspace(
  state: DesktopSnapshot,
  hostId: string,
  session: SessionItem,
): boolean {
  const activeWs = state.activeWorkspace;
  if (activeWs && activeWs.hostId === hostId) {
    if (activeWs.cwd && session.cwd && sameWorkspacePath(session.cwd, activeWs.cwd)) {
      return true;
    }
    if (activeWs.project && session.project === activeWs.project) {
      return true;
    }
  }
  const activeSession = state.activeSessionId
    ? state.sessions.find((s) => s.id === state.activeSessionId)
    : undefined;
  if (activeSession && activeSession.hostId === hostId) {
    if (
      activeSession.cwd &&
      session.cwd &&
      sameWorkspacePath(session.cwd, activeSession.cwd)
    ) {
      return true;
    }
    if (activeSession.project && session.project === activeSession.project) {
      return true;
    }
  }
  return false;
}

/**
 * Pure check for whether a host currently passes the Cooperative Prefetch
 * Activation Gate.
 */
export function isHostEligibleForPrefetch(
  state: DesktopSnapshot,
  hostId: string,
): boolean {
  const host = state.hosts.find((h) => h.id === hostId);
  if (!host || host.status !== "online" || host.lifecycle === "hidden") {
    return false;
  }
  if (state.hostHydrationByNode?.[hostId]?.tier1 !== "ready") {
    return false;
  }

  // Active session gate: never compete while active session is loading or streaming.
  const activeId = state.activeSessionId;
  if (activeId) {
    if (state.historyStatusBySession?.[activeId] === "loading") {
      return false;
    }
    const activeSession = state.sessions.find((s) => s.id === activeId);
    if (activeSession && activeSession.status === "running") {
      return false;
    }
  }

  // Never compete while any session on the host is actively streaming.
  if (
    state.sessions.some(
      (s) => s.hostId === hostId && !s.archived && s.status === "running",
    )
  ) {
    return false;
  }

  return true;
}

/**
 * Pure priority candidate collector for a host:
 * - Non-archived, non-draft, non-subagent, non-running sessions on `hostId`
 * - Excludes active session, sessions already loaded in memory, and sessions
 *   whose synchronous cache entry already satisfies `isCacheWatermarkFresh`
 * - Prioritizes active workspace/project first, then MRU (`updatedAtMs` desc)
 * - Caps at `maxCandidatesPerHost`
 */
export function collectPrefetchCandidates(
  state: DesktopSnapshot,
  hostId: string,
  cache: SessionHistoryCacheAdapter,
  maxCandidatesPerHost = DEFAULT_PREFETCH_MAX_CANDIDATES_PER_HOST,
): SessionItem[] {
  const cap = Math.max(0, Math.floor(maxCandidatesPerHost));
  if (cap === 0) return [];

  const eligible: Array<{
    readonly session: SessionItem;
    readonly inActiveWs: boolean;
  }> = [];

  for (const s of state.sessions) {
    if (s.hostId !== hostId) continue;
    if (s.archived || s.status === "archived") continue;
    if (s.isDraft || s.id.startsWith("draft:")) continue;
    if (s.origin === "subagent") continue;
    if (s.status === "running") continue;
    if (s.id === state.activeSessionId) continue;
    if ((state.messagesBySession[s.id]?.length ?? 0) > 0) continue;

    const cachedSync = cache.getSync(hostId, s.id);
    if (cachedSync && isCacheWatermarkFresh(cachedSync, s)) {
      continue;
    }

    eligible.push({
      session: s,
      inActiveWs: sessionMatchesActiveWorkspace(state, hostId, s),
    });
  }

  eligible.sort((a, b) => {
    if (a.inActiveWs !== b.inActiveWs) return a.inActiveWs ? -1 : 1;
    const aTime = a.session.updatedAtMs ?? 0;
    const bTime = b.session.updatedAtMs ?? 0;
    if (aTime !== bTime) return bTime - aTime;
    return a.session.id.localeCompare(b.session.id);
  });

  return eligible.slice(0, cap).map((entry) => entry.session);
}

function reduceAcpEventsHeadlessly(
  state: DesktopSnapshot,
  hostId: string,
  session: SessionItem,
  cached: SessionHistoryCacheEntry | null,
  response: Parameters<typeof applyMetisSessionEventsToDesktopState>[2],
  now: () => number,
): {
  readonly messages: DesktopSnapshot["messagesBySession"][string];
  readonly lastSeq: number;
} {
  const headless = buildInitialLiveSnapshot();
  const host = state.hosts.find((h) => h.id === hostId);
  if (host) headless.hosts.push(structuredClone(host));
  headless.sessions.push(structuredClone(session));

  const isIncremental = Boolean(
    cached &&
      !response.truncated &&
      cached.watermark.lastSeq !== undefined &&
      cached.watermark.lastSeq > 0,
  );
  if (isIncremental && cached) {
    headless.messagesBySession[session.id] = structuredClone(
      cached.messages,
    ) as DesktopSnapshot["messagesBySession"][string];
    seedAppliedSessionEventSeq(headless, session.id, cached.watermark.lastSeq!);
  }

  const applied = applyMetisSessionEventsToDesktopState(
    headless,
    hostId,
    response,
    { now, isReplay: true },
  );
  const maxEventSeq = response.events.reduce(
    (max, ev) => (ev.seq > max ? ev.seq : max),
    0,
  );
  const nextSeq = response.truncated
    ? Math.max(applied.lastSeq, maxEventSeq)
    : Math.max(
        isIncremental ? (cached?.watermark.lastSeq ?? 0) : 0,
        applied.lastSeq,
        maxEventSeq,
      );

  return {
    messages: headless.messagesBySession[session.id] ?? [],
    lastSeq: nextSeq,
  };
}

export function createSessionPrefetchScheduler(
  deps: SessionPrefetchSchedulerDeps,
): SessionPrefetchScheduler {
  const { api, state, cache, onPrefetchComplete } = deps;
  const maxCandidatesPerHost = Math.max(
    0,
    Math.floor(
      deps.maxCandidatesPerHost ?? DEFAULT_PREFETCH_MAX_CANDIDATES_PER_HOST,
    ),
  );
  const spacingMs = Math.max(0, deps.spacingMs ?? DEFAULT_PREFETCH_SPACING_MS);
  const cooldownMs = Math.max(
    0,
    deps.cooldownMs ?? DEFAULT_PREFETCH_COOLDOWN_MS,
  );
  const maxDshMessages = Math.max(
    1,
    Math.floor(deps.maxDshMessages ?? DEFAULT_PREFETCH_MAX_DSH_MESSAGES),
  );
  const enabled = deps.enabled ?? true;
  const now = deps.now ?? (() => Date.now());
  const schedule = deps.schedule ?? defaultSchedule;
  const cancel = deps.cancel ?? defaultCancel;

  const pendingHosts = new Set<string>();
  const completedSignatureByKey = new Map<string, string>();
  let generation = 0;
  let preemptCount = 0;
  let paused = false;
  let disposed = false;
  let inFlightKey: string | null = null;
  let timerHandle: unknown | null = null;
  let cooldownUntilMs = 0;

  const clearTimer = (): void => {
    if (timerHandle !== null) {
      cancel(timerHandle);
      timerHandle = null;
    }
  };

  const schedulePump = (delayMs: number): void => {
    if (disposed || paused || !enabled) return;
    clearTimer();
    const expectedGen = generation;
    timerHandle = schedule(() => {
      timerHandle = null;
      if (disposed || paused || generation !== expectedGen) return;
      void pump();
    }, Math.max(0, delayMs));
  };

  const orderedHosts = (): string[] => {
    const hosts = Array.from(pendingHosts);
    const activeHostId =
      state.activeWorkspace?.hostId ??
      (state.activeSessionId
        ? state.sessions.find((s) => s.id === state.activeSessionId)?.hostId
        : undefined);
    if (!activeHostId) return hosts;
    return hosts.sort((a, b) => {
      if (a === activeHostId) return -1;
      if (b === activeHostId) return 1;
      return 0;
    });
  };

  const nextCandidate = (): {
    readonly hostId: string;
    readonly session: SessionItem;
  } | null => {
    for (const hostId of orderedHosts()) {
      const host = state.hosts.find((h) => h.id === hostId);
      if (!host || host.status !== "online" || host.lifecycle === "hidden") {
        pendingHosts.delete(hostId);
        continue;
      }
      if (!isHostEligibleForPrefetch(state, hostId)) {
        continue;
      }
      const candidates = collectPrefetchCandidates(
        state,
        hostId,
        cache,
        maxCandidatesPerHost,
      );
      for (const session of candidates) {
        const key = sessionKey(hostId, session.id);
        if (
          completedSignatureByKey.get(key) ===
          sessionWatermarkSignature(session)
        ) {
          continue;
        }
        return { hostId, session };
      }
      // All current candidates for this host are loaded/fresh/completed.
      pendingHosts.delete(hostId);
    }
    return null;
  };

  const prefetchDshSession = async (
    hostId: string,
    session: SessionItem,
    expectedGen: number,
  ): Promise<boolean> => {
    if (!api.chat?.history) return false;
    const res = await safeInvoke(() =>
      api.chat?.history({
        nodeId: hostId,
        sessionId: session.id,
        limit: maxDshMessages,
        maxMessages: maxDshMessages,
      }),
    );
    if (disposed || paused || generation !== expectedGen) return false;
    if (!res?.ok || res.data === undefined) return false;

    const msgs = normalizeChatHistory(res.data);
    const rawAsOf = isRec(res.data)
      ? (finiteNum(res.data.asOfSeq) ?? finiteNum(res.data.lastSeq))
      : undefined;
    const entry = buildSessionHistoryCacheEntry({
      hostId,
      sessionId: session.id,
      protocol: "dsh",
      messages: msgs,
      asOfSeq: rawAsOf ?? session.asOfSeq,
      updatedAtMs: session.updatedAtMs,
      now,
    });
    if (disposed || paused || generation !== expectedGen) return false;
    await cache.set(entry);
    onPrefetchComplete?.({
      hostId,
      sessionId: session.id,
      protocol: "dsh",
      messageCount: entry.messages.length,
    });
    return true;
  };

  const prefetchAcpSession = async (
    hostId: string,
    session: SessionItem,
    cached: SessionHistoryCacheEntry | null,
    expectedGen: number,
  ): Promise<boolean> => {
    if (!api.runtime?.sessionEvents) return false;
    const sinceSeq =
      cached &&
      cached.watermark.lastSeq !== undefined &&
      cached.watermark.lastSeq > 0
        ? cached.watermark.lastSeq
        : 0;

    let res = await safeInvoke(() =>
      api.runtime?.sessionEvents({
        nodeId: hostId,
        sessionId: session.id,
        sinceSeq,
        waitMs: 0,
      }),
    );
    if (disposed || paused || generation !== expectedGen) return false;
    if (!res?.ok || !res.data) return false;

    let effectiveCached = cached;
    const serverLastSeq =
      finiteNum(res.data.lastSeq) ?? finiteNum(res.data.session?.lastSeq);
    const resetRequired =
      (res.data as { readonly resetRequired?: unknown }).resetRequired === true;

    if (
      effectiveCached &&
      shouldInvalidateCachedHistory({
        protocol: "acp",
        cached: effectiveCached,
        truncated: res.data.truncated === true,
        resetRequired,
        serverLastSeq,
      })
    ) {
      await cache.delete(hostId, session.id);
      if (disposed || paused || generation !== expectedGen) return false;
      effectiveCached = null;
      if (res.data.truncated !== true) {
        res = await safeInvoke(() =>
          api.runtime?.sessionEvents({
            nodeId: hostId,
            sessionId: session.id,
            sinceSeq: 0,
            waitMs: 0,
          }),
        );
        if (disposed || paused || generation !== expectedGen) return false;
        if (!res?.ok || !res.data) return false;
      }
    }

    if (res.data.hasMore === true) {
      // Do not persist a partial page during best-effort background prefetch.
      return false;
    }

    const reduced = reduceAcpEventsHeadlessly(
      state,
      hostId,
      session,
      effectiveCached,
      res.data,
      now,
    );
    const entry = buildSessionHistoryCacheEntry({
      hostId,
      sessionId: session.id,
      protocol: "acp",
      messages: reduced.messages,
      lastSeq: reduced.lastSeq,
      updatedAtMs: res.data.session?.lastActivityMs ?? session.updatedAtMs,
      now,
    });
    if (disposed || paused || generation !== expectedGen) return false;
    await cache.set(entry);
    if (disposed || paused || generation !== expectedGen) return false;
    onPrefetchComplete?.({
      hostId,
      sessionId: session.id,
      protocol: "acp",
      messageCount: entry.messages.length,
    });
    return true;
  };

  const pump = async (): Promise<void> => {
    if (disposed || paused || !enabled || inFlightKey !== null) return;

    const remainingCooldown = cooldownUntilMs - now();
    if (remainingCooldown > 0) {
      if (pendingHosts.size > 0) {
        schedulePump(remainingCooldown);
      }
      return;
    }

    const candidate = nextCandidate();
    if (!candidate) return;

    const { hostId, session } = candidate;
    const key = sessionKey(hostId, session.id);
    const expectedGen = generation;
    inFlightKey = key;
    let executedNetworkRpc = false;

    try {
      const cached = await cache.get(hostId, session.id);
      if (disposed || paused || generation !== expectedGen) return;

      // Re-verify gate & freshness after async disk cache check.
      const currentSession = state.sessions.find((s) => s.id === session.id);
      if (
        !currentSession ||
        currentSession.archived ||
        currentSession.status === "running" ||
        currentSession.id === state.activeSessionId ||
        (state.messagesBySession[currentSession.id]?.length ?? 0) > 0 ||
        !isHostEligibleForPrefetch(state, hostId)
      ) {
        return;
      }

      if (cached && isCacheWatermarkFresh(cached, currentSession)) {
        completedSignatureByKey.set(
          key,
          sessionWatermarkSignature(currentSession),
        );
        return;
      }

      executedNetworkRpc = true;
      if (isAcpSession(currentSession)) {
        await prefetchAcpSession(hostId, currentSession, cached, expectedGen);
      } else {
        await prefetchDshSession(hostId, currentSession, expectedGen);
      }

      if (!disposed && !paused && generation === expectedGen) {
        completedSignatureByKey.set(
          key,
          sessionWatermarkSignature(currentSession),
        );
      }
    } catch {
      // Prefetch is strictly best-effort and must never surface errors.
      if (!disposed && !paused && generation === expectedGen) {
        completedSignatureByKey.set(key, sessionWatermarkSignature(session));
      }
    } finally {
      if (generation === expectedGen && inFlightKey === key) {
        inFlightKey = null;
      }
      if (!disposed && !paused && generation === expectedGen) {
        const hasMore = nextCandidate() !== null;
        if (hasMore) {
          schedulePump(executedNetworkRpc ? spacingMs : 0);
        }
      }
    }
  };

  return {
    scheduleHost(hostId: string): void {
      if (disposed || !enabled || !hostId) return;
      pendingHosts.add(hostId);
      if (paused || inFlightKey !== null) return;
      const delay = Math.max(0, cooldownUntilMs - now());
      if (timerHandle === null) {
        schedulePump(delay);
      }
    },
    scheduleAllEligible(): void {
      if (disposed || !enabled) return;
      for (const host of state.hosts) {
        if (isHostEligibleForPrefetch(state, host.id)) {
          pendingHosts.add(host.id);
        }
      }
      if (paused || inFlightKey !== null || pendingHosts.size === 0) return;
      const delay = Math.max(0, cooldownUntilMs - now());
      if (timerHandle === null) {
        schedulePump(delay);
      }
    },
    preempt(_reason: string): void {
      if (disposed) return;
      generation += 1;
      preemptCount += 1;
      inFlightKey = null;
      clearTimer();
      cooldownUntilMs = now() + cooldownMs;
      if (!paused && enabled && pendingHosts.size > 0) {
        schedulePump(cooldownMs);
      }
    },
    pause(): void {
      if (disposed) return;
      paused = true;
      generation += 1;
      inFlightKey = null;
      clearTimer();
    },
    resume(): void {
      if (disposed || !paused) return;
      paused = false;
      if (enabled && pendingHosts.size > 0) {
        const delay = Math.max(0, cooldownUntilMs - now());
        schedulePump(delay);
      }
    },
    clearHost(hostId: string): void {
      if (!hostId) return;
      pendingHosts.delete(hostId);
      const prefix = `${hostId}\0`;
      for (const key of Array.from(completedSignatureByKey.keys())) {
        if (key.startsWith(prefix)) {
          completedSignatureByKey.delete(key);
        }
      }
      if (inFlightKey && inFlightKey.startsWith(prefix)) {
        generation += 1;
        inFlightKey = null;
        clearTimer();
        if (!paused && !disposed && enabled && pendingHosts.size > 0) {
          schedulePump(Math.max(0, cooldownUntilMs - now()));
        }
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      generation += 1;
      inFlightKey = null;
      clearTimer();
      pendingHosts.clear();
      completedSignatureByKey.clear();
    },
    getStats(): SessionPrefetchStats {
      return {
        running: inFlightKey !== null,
        paused,
        inFlightKey,
        pendingHosts: Array.from(pendingHosts),
        preemptCount,
      };
    },
  };
}
