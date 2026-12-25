import {
  isNotConnected,
  safeInvoke,
  type ElectronDesktopApi,
  type ElectronIpcResult,
} from "./electron-ipc-types";
import { formatUserError } from "./error-messages";
import type {
  ChiefEventDto,
  ChiefMessageDto,
  ChiefNodeState,
  ChiefRolloverDto,
  ChiefSendRequest,
  ChiefTimelineQuery,
  DesktopSnapshot,
  QueuedMessageItem,
  RendererBridge,
} from "./types";

export type ChiefBridgeMethods = Required<
  Pick<
    RendererBridge,
    | "loadChiefState"
    | "loadChiefTimeline"
    | "sendChiefMessage"
    | "updateChiefConfig"
    | "cancelChief"
    | "getChiefMemory"
    | "updateChiefMemory"
    | "rolloverChief"
  >
>;

type MutableChiefPatch = {
  -readonly [K in keyof ChiefNodeState]?: ChiefNodeState[K];
};

export interface ElectronChiefController extends ChiefBridgeMethods {
  startChiefEvents(nodeId: string): void;
  stopChiefEvents(nodeId: string): void;
  clearNode(nodeId: string): void;
  isWatching(nodeId: string): boolean;
  dispose(): void;
}

export interface ElectronChiefActionsOptions {
  readonly now?: () => number;
  readonly eventsWaitMs?: number;
  readonly pollIntervalMs?: number;
  readonly errorBackoffScheduleMs?: readonly number[];
  readonly onDelegationDiscovered?: (
    nodeId: string,
    childSessionIds: readonly string[],
  ) => void;
  readonly onWorkBindingHint?: (
    nodeId: string,
    bindings: ReadonlyArray<{
      readonly childSessionId: string;
      readonly workId?: string;
    }>,
    shouldRefreshBridge: boolean,
  ) => void;
}

const DEFAULT_EVENTS_WAIT_MS = 25_000;
const DEFAULT_POLL_INTERVAL_MS = 16;
const DEFAULT_ERROR_BACKOFF_SCHEDULE_MS: readonly number[] = [
  500, 1_000, 2_000, 4_000, 8_000, 15_000,
];
const MAX_RECENT_ROLLOVERS = 20;

interface ChiefEventWatcher {
  readonly generation: number;
  running: boolean;
  errorCount: number;
  retryTimer?: ReturnType<typeof setTimeout>;
}

export function createInitialChiefNodeState(): ChiefNodeState {
  return {
    supported: true,
    hydration: "idle",
    error: null,
    thread: null,
    status: "idle",
    messages: [],
    hasMoreBefore: false,
    latestSeq: 0,
    latestEventSeq: 0,
    liveTurn: null,
    activeDelegations: [],
    pendingAttentionCount: 0,
    queuedMessages: [],
  };
}

function isOptimisticChiefMessage(msg: ChiefMessageDto): boolean {
  return msg.meta.optimistic === true || msg.id.startsWith("optimistic-chief-");
}

function getIdempotencyKey(msg: ChiefMessageDto): string | undefined {
  const raw = msg.meta.idempotencyKey;
  return typeof raw === "string" && raw.trim().length > 0
    ? raw.trim()
    : undefined;
}

function isChiefUnsupported(res: ElectronIpcResult | undefined): boolean {
  if (!res) return false;
  if (
    !res.ok &&
    (res.code === "CHIEF_UNSUPPORTED" ||
      res.code === "UNSUPPORTED" ||
      res.code === "UNSUPPORTED_METHOD")
  ) {
    return true;
  }
  const data = res.data as { readonly supported?: boolean } | undefined;
  return Boolean(res.ok && data && data.supported === false);
}

function formatChiefFailure(
  res: ElectronIpcResult | undefined,
  fallback: string,
): string {
  if (!res?.error?.trim()) return fallback;
  return formatUserError(res.error.trim());
}

function hasSendContent(req: ChiefSendRequest): boolean {
  if (typeof req.text === "string" && req.text.trim().length > 0) return true;
  if (Array.isArray(req.attachments) && req.attachments.length > 0) return true;
  if (Array.isArray(req.resourceLinks) && req.resourceLinks.length > 0) {
    return true;
  }
  if (Array.isArray(req.contentParts) && req.contentParts.length > 0) {
    return true;
  }
  return false;
}

/**
 * Merge incoming real or optimistic Chief messages into the current timeline,
 * deduplicating by `id` / positive `seq`, reconciling optimistic user messages
 * by `meta.idempotencyKey`, and keeping real messages sorted monotonically by `seq`.
 */
export function mergeChiefMessages(
  existing: readonly ChiefMessageDto[],
  incoming: readonly ChiefMessageDto[],
): { readonly messages: ChiefMessageDto[]; readonly maxRealSeq: number } {
  const realById = new Map<string, ChiefMessageDto>();
  const idBySeq = new Map<number, string>();
  const optimistic: ChiefMessageDto[] = [];
  const optimisticKeys = new Set<string>();
  const confirmedUserKeys = new Set<string>();

  const upsertReal = (msg: ChiefMessageDto): void => {
    if (msg.kind === "user") {
      const key = getIdempotencyKey(msg);
      if (key) confirmedUserKeys.add(key);
    }
    if (msg.seq > 0) {
      const prevIdForSeq = idBySeq.get(msg.seq);
      if (prevIdForSeq && prevIdForSeq !== msg.id) {
        realById.delete(prevIdForSeq);
      }
      idBySeq.set(msg.seq, msg.id);
    }
    realById.set(msg.id, msg);
  };

  for (const msg of existing) {
    if (isOptimisticChiefMessage(msg)) {
      const key = getIdempotencyKey(msg);
      if (!key || !optimisticKeys.has(key)) {
        if (key) optimisticKeys.add(key);
        optimistic.push(msg);
      }
    } else {
      upsertReal(msg);
    }
  }

  for (const msg of incoming) {
    if (isOptimisticChiefMessage(msg)) {
      const key = getIdempotencyKey(msg);
      if (key && (confirmedUserKeys.has(key) || optimisticKeys.has(key))) {
        continue;
      }
      if (key) optimisticKeys.add(key);
      optimistic.push(msg);
    } else {
      upsertReal(msg);
    }
  }

  const realSorted = [...realById.values()].sort((a, b) => {
    if (a.seq !== b.seq) return a.seq - b.seq;
    if (a.createdAt !== b.createdAt) {
      return a.createdAt < b.createdAt ? -1 : 1;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const remainingOptimistic = optimistic.filter((msg) => {
    const key = getIdempotencyKey(msg);
    return !key || !confirmedUserKeys.has(key);
  });

  let maxRealSeq = 0;
  for (const msg of realSorted) {
    if (msg.seq > maxRealSeq) maxRealSeq = msg.seq;
  }

  return {
    messages: [...realSorted, ...remainingOptimistic],
    maxRealSeq,
  };
}

function removeOptimisticMessage(
  existing: readonly ChiefMessageDto[],
  optimisticId: string,
  idempotencyKey?: string,
): ChiefMessageDto[] {
  return existing.filter((msg) => {
    if (!isOptimisticChiefMessage(msg)) return true;
    if (msg.id === optimisticId) return false;
    if (idempotencyKey && getIdempotencyKey(msg) === idempotencyKey) {
      return false;
    }
    return true;
  });
}

function prependRolloverDeduped(
  existing: readonly ChiefRolloverDto[] | undefined,
  rollover: ChiefRolloverDto,
): ChiefRolloverDto[] {
  const prev = existing ?? [];
  const next = [rollover, ...prev.filter((r) => r.id !== rollover.id)];
  return next.slice(0, MAX_RECENT_ROLLOVERS);
}

function getMinRealSeq(messages: readonly ChiefMessageDto[]): number {
  let min = Number.POSITIVE_INFINITY;
  for (const msg of messages) {
    if (!isOptimisticChiefMessage(msg) && msg.seq > 0 && msg.seq < min) {
      min = msg.seq;
    }
  }
  return min;
}

function getMaxRealSeq(messages: readonly ChiefMessageDto[]): number {
  let max = 0;
  for (const msg of messages) {
    if (!isOptimisticChiefMessage(msg) && msg.seq > max) {
      max = msg.seq;
    }
  }
  return max;
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref?: () => void }).unref?.();
  }
}

export function createElectronChiefActions(
  api: ElectronDesktopApi,
  state: DesktopSnapshot,
  emit: () => void,
  opts?: ElectronChiefActionsOptions,
): ElectronChiefController {
  const now = opts?.now ?? (() => Date.now());
  const eventsWaitMs = opts?.eventsWaitMs ?? DEFAULT_EVENTS_WAIT_MS;
  const pollIntervalMs = opts?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const errorBackoffScheduleMs =
    opts?.errorBackoffScheduleMs && opts.errorBackoffScheduleMs.length > 0
      ? opts.errorBackoffScheduleMs
      : DEFAULT_ERROR_BACKOFF_SCHEDULE_MS;

  const stateSeqByNode = new Map<string, number>();
  const timelineSeqByNode = new Map<string, number>();
  const beforeTimelineSeqByNode = new Map<string, number>();
  const hasMoreBeforeKnownByNode = new Set<string>();
  const catchUpInFlightByNode = new Map<string, Promise<void>>();
  const watchers = new Map<string, ChiefEventWatcher>();
  let nextWatcherGen = 1;
  let optimisticCounter = 0;
  let disposed = false;

  const hasChiefEntry = (nodeId: string): boolean =>
    Boolean(
      state.chiefByNode &&
        Object.prototype.hasOwnProperty.call(state.chiefByNode, nodeId),
    );

  const getChiefState = (nodeId: string): ChiefNodeState => {
    if (!state.chiefByNode) state.chiefByNode = {};
    let entry = state.chiefByNode[nodeId];
    if (!entry) {
      entry = createInitialChiefNodeState();
      state.chiefByNode[nodeId] = entry;
    }
    return entry;
  };

  const setChiefState = (
    nodeId: string,
    patch: Partial<ChiefNodeState>,
  ): ChiefNodeState => {
    const prev = getChiefState(nodeId);
    const next: ChiefNodeState = {
      ...prev,
      ...patch,
    };
    state.chiefByNode![nodeId] = next;
    return next;
  };

  const isHostOnlineAndVisible = (nodeId: string): boolean => {
    const host = state.hosts.find((h) => h.id === nodeId);
    return !host || (host.status === "online" && host.lifecycle !== "hidden");
  };

  const isHostOffline = (nodeId: string): boolean => {
    const host = state.hosts.find((h) => h.id === nodeId);
    return Boolean(host && host.status === "offline");
  };

  const markUnsupported = (nodeId: string): void => {
    stopChiefEvents(nodeId);
    setChiefState(nodeId, {
      supported: false,
      hydration: "ready",
      error: null,
      liveTurn: null,
    });
    emit();
  };

  const isWatcherCurrent = (nodeId: string, generation: number): boolean => {
    if (disposed) return false;
    const entry = watchers.get(nodeId);
    return Boolean(entry && entry.running && entry.generation === generation);
  };

  const stopChiefEvents = (nodeId: string): void => {
    const entry = watchers.get(nodeId);
    if (!entry) return;
    entry.running = false;
    if (entry.retryTimer !== undefined) {
      clearTimeout(entry.retryTimer);
      entry.retryTimer = undefined;
    }
    watchers.delete(nodeId);
  };

  const clearNode = (nodeId: string): void => {
    stopChiefEvents(nodeId);
    stateSeqByNode.set(nodeId, (stateSeqByNode.get(nodeId) ?? 0) + 1);
    timelineSeqByNode.set(nodeId, (timelineSeqByNode.get(nodeId) ?? 0) + 1);
    beforeTimelineSeqByNode.set(
      nodeId,
      (beforeTimelineSeqByNode.get(nodeId) ?? 0) + 1,
    );
    hasMoreBeforeKnownByNode.delete(nodeId);
    catchUpInFlightByNode.delete(nodeId);
    if (state.chiefByNode) {
      delete state.chiefByNode[nodeId];
    }
  };

  const applyChiefEvent = (
    nodeId: string,
    event: ChiefEventDto,
    discoveredChildIds?: Set<string>,
    discoveredBindings?: Map<string, string | undefined>,
    refreshSignal?: { shouldRefreshBridge: boolean },
  ): boolean => {
    const cur = getChiefState(nodeId);
    if (
      typeof event.eventSeq !== "number" ||
      !Number.isFinite(event.eventSeq) ||
      event.eventSeq <= cur.latestEventSeq
    ) {
      return false;
    }

    const collectDelegation = (rawChildId: unknown, rawWorkId?: unknown): void => {
      if (typeof rawChildId !== "string") return;
      const trimmed = rawChildId.trim();
      if (!trimmed) return;
      discoveredChildIds?.add(trimmed);
      if (discoveredBindings) {
        const workId =
          typeof rawWorkId === "string" && rawWorkId.trim()
            ? rawWorkId.trim()
            : undefined;
        const prev = discoveredBindings.get(trimmed);
        if (workId || !discoveredBindings.has(trimmed)) {
          discoveredBindings.set(trimmed, workId ?? prev);
        }
      }
    };

    const patch: {
      latestEventSeq: number;
      latestSeq?: number;
      messages?: ChiefMessageDto[];
      liveTurn?: ChiefNodeState["liveTurn"];
      thread?: ChiefNodeState["thread"];
      status?: ChiefNodeState["status"];
      pendingAttentionCount?: number;
      activeDelegations?: ChiefNodeState["activeDelegations"];
      queuedMessages?: readonly QueuedMessageItem[];
      recentRollovers?: ChiefRolloverDto[];
    } = {
      latestEventSeq: event.eventSeq,
    };

    switch (event.kind) {
      case "message_appended":
      case "message_updated": {
        if (event.message) {
          const merged = mergeChiefMessages(cur.messages, [event.message]);
          patch.messages = merged.messages;
          patch.latestSeq = Math.max(cur.latestSeq, merged.maxRealSeq);
          if (event.message.kind === "delegation_card") {
            collectDelegation(
              event.message.meta.childSessionId,
              event.message.meta.workId,
            );
            if (refreshSignal) refreshSignal.shouldRefreshBridge = true;
          }
        }
        break;
      }
      case "live_turn_delta": {
        const nextLive = event.liveTurn ?? null;
        patch.liveTurn = nextLive;
        if (nextLive) {
          patch.status =
            nextLive.status === "rolling_over" ? "rolling_over" : "running";
        }
        break;
      }
      case "live_turn_cleared": {
        patch.liveTurn = null;
        break;
      }
      case "state_changed": {
        if (event.thread !== undefined) patch.thread = event.thread;
        if (event.status !== undefined) patch.status = event.status;
        if (event.pendingAttentionCount !== undefined) {
          patch.pendingAttentionCount = event.pendingAttentionCount;
        }
        if (event.activeDelegations !== undefined) {
          patch.activeDelegations = [...event.activeDelegations];
          for (const d of event.activeDelegations) {
            collectDelegation(d.childSessionId, d.workId);
          }
          if (refreshSignal && event.activeDelegations.length > 0) {
            refreshSignal.shouldRefreshBridge = true;
          }
        }
        if (event.queuedMessages !== undefined) {
          const nextQueued = event.queuedMessages.map((q) => ({ ...q }));
          patch.queuedMessages = nextQueued;
          const backingSid =
            (event.thread ?? cur.thread)?.activeSessionId ?? null;
          if (backingSid) {
            const mutable = state as {
              queuedMessagesBySession?: Record<
                string,
                readonly QueuedMessageItem[]
              >;
            };
            if (!mutable.queuedMessagesBySession) {
              mutable.queuedMessagesBySession = {};
            }
            mutable.queuedMessagesBySession[backingSid] = nextQueued;
          }
        }
        break;
      }
      case "rollover_started": {
        patch.status = event.status ?? "rolling_over";
        if (event.thread !== undefined) patch.thread = event.thread;
        if (event.liveTurn !== undefined) patch.liveTurn = event.liveTurn;
        break;
      }
      case "rollover_completed": {
        patch.status = event.status ?? "idle";
        if (event.thread !== undefined) patch.thread = event.thread;
        if (event.rollover) {
          patch.recentRollovers = prependRolloverDeduped(
            cur.recentRollovers,
            event.rollover,
          );
        }
        break;
      }
      case "delegation_updated": {
        if (event.activeDelegations !== undefined) {
          patch.activeDelegations = [...event.activeDelegations];
          for (const d of event.activeDelegations) {
            collectDelegation(d.childSessionId, d.workId);
          }
          for (const prev of cur.activeDelegations) {
            collectDelegation(prev.childSessionId, prev.workId);
          }
          if (refreshSignal) refreshSignal.shouldRefreshBridge = true;
        }
        break;
      }
    }

    setChiefState(nodeId, patch);
    return true;
  };

  const scheduleNextPoll = (
    nodeId: string,
    watcher: ChiefEventWatcher,
    delayMs: number,
  ): void => {
    if (!isWatcherCurrent(nodeId, watcher.generation)) return;
    if (watcher.retryTimer !== undefined) {
      clearTimeout(watcher.retryTimer);
    }
    watcher.retryTimer = setTimeout(() => {
      watcher.retryTimer = undefined;
      void runPollIteration(nodeId, watcher);
    }, Math.max(0, delayMs));
    unrefTimer(watcher.retryTimer);
  };

  const runPollIteration = async (
    nodeId: string,
    watcher: ChiefEventWatcher,
  ): Promise<void> => {
    if (!isWatcherCurrent(nodeId, watcher.generation)) return;
    if (!api.chief?.events || !isHostOnlineAndVisible(nodeId)) {
      stopChiefEvents(nodeId);
      return;
    }
    const cur = getChiefState(nodeId);
    if (!cur.supported) {
      stopChiefEvents(nodeId);
      return;
    }

    const res = await safeInvoke(() =>
      api.chief!.events({
        nodeId,
        afterSeq: cur.latestEventSeq,
        waitMs: eventsWaitMs,
      }),
    );

    if (!isWatcherCurrent(nodeId, watcher.generation)) return;
    if (!hasChiefEntry(nodeId)) {
      stopChiefEvents(nodeId);
      return;
    }

    if (isChiefUnsupported(res)) {
      markUnsupported(nodeId);
      return;
    }

    if (isNotConnected(res)) {
      stopChiefEvents(nodeId);
      return;
    }

    if (!res?.ok || !res.data || !("events" in res.data)) {
      const idx = Math.min(
        watcher.errorCount,
        errorBackoffScheduleMs.length - 1,
      );
      const delayMs = errorBackoffScheduleMs[idx] ?? 1_000;
      watcher.errorCount += 1;
      scheduleNextPoll(nodeId, watcher, delayMs);
      return;
    }

    watcher.errorCount = 0;
    const payload = res.data;
    const sortedEvents = [...payload.events].sort(
      (a, b) => a.eventSeq - b.eventSeq,
    );
    const before = getChiefState(nodeId);
    const prevEventSeq = before.latestEventSeq;
    const prevLoadedMaxSeq = getMaxRealSeq(before.messages);
    const discoveredChildIds = new Set<string>();
    const discoveredBindings = new Map<string, string | undefined>();
    const refreshSignal = { shouldRefreshBridge: false };
    let changed = false;
    for (const ev of sortedEvents) {
      if (
        applyChiefEvent(
          nodeId,
          ev,
          discoveredChildIds,
          discoveredBindings,
          refreshSignal,
        )
      ) {
        changed = true;
      }
    }

    const after = getChiefState(nodeId);
    const metaPatch: MutableChiefPatch = {};
    const cursorReset =
      typeof payload.latestEventSeq === "number" &&
      Number.isFinite(payload.latestEventSeq) &&
      payload.latestEventSeq < after.latestEventSeq;
    const hasRingGap =
      !cursorReset &&
      prevEventSeq > 0 &&
      ((sortedEvents.length > 0 &&
        sortedEvents[0]!.eventSeq > prevEventSeq + 1) ||
        (sortedEvents.length === 0 && payload.latestEventSeq > prevEventSeq));
    const loadedMaxSeq = getMaxRealSeq(after.messages);
    const hasMessageGap =
      !cursorReset &&
      typeof payload.latestMessageSeq === "number" &&
      Number.isFinite(payload.latestMessageSeq) &&
      payload.latestMessageSeq > loadedMaxSeq;

    if (cursorReset) {
      metaPatch.latestEventSeq = payload.latestEventSeq;
    } else if (payload.latestEventSeq > after.latestEventSeq) {
      metaPatch.latestEventSeq = payload.latestEventSeq;
    }
    if (
      sortedEvents.length === 0 &&
      payload.status &&
      payload.status !== after.status
    ) {
      metaPatch.status = payload.status;
    }
    if (Object.keys(metaPatch).length > 0) {
      setChiefState(nodeId, metaPatch);
      changed = true;
    }

    if (discoveredBindings.size > 0 || refreshSignal.shouldRefreshBridge) {
      const bindingHints = [...discoveredBindings.entries()].map(
        ([childSessionId, workId]) => ({
          childSessionId,
          ...(workId ? { workId } : {}),
        }),
      );
      opts?.onWorkBindingHint?.(
        nodeId,
        bindingHints,
        refreshSignal.shouldRefreshBridge,
      );
    }
    if (changed) emit();
    if (discoveredChildIds.size > 0) {
      opts?.onDelegationDiscovered?.(nodeId, [...discoveredChildIds]);
    }
    if (cursorReset) {
      void controller.loadChiefState(nodeId);
      triggerCatchUp(nodeId, loadedMaxSeq);
    } else if (hasRingGap || hasMessageGap) {
      triggerCatchUp(nodeId, hasRingGap ? prevLoadedMaxSeq : loadedMaxSeq);
    }
    scheduleNextPoll(nodeId, watcher, pollIntervalMs);
  };

  const triggerCatchUp = (nodeId: string, afterSeq: number): void => {
    if (disposed || catchUpInFlightByNode.has(nodeId)) return;
    const promise = controller
      .loadChiefTimeline(nodeId, { afterSeq })
      .finally(() => {
        if (catchUpInFlightByNode.get(nodeId) === promise) {
          catchUpInFlightByNode.delete(nodeId);
        }
      });
    catchUpInFlightByNode.set(nodeId, promise);
  };

  const startChiefEvents = (nodeId: string): void => {
    if (disposed || !nodeId || !api.chief?.events) return;
    if (!isHostOnlineAndVisible(nodeId)) return;
    if (state.chiefByNode?.[nodeId]?.supported === false) return;
    const existing = watchers.get(nodeId);
    if (existing?.running) return;

    const watcher: ChiefEventWatcher = {
      generation: nextWatcherGen++,
      running: true,
      errorCount: 0,
    };
    watchers.set(nodeId, watcher);
    void runPollIteration(nodeId, watcher);
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    hasMoreBeforeKnownByNode.clear();
    catchUpInFlightByNode.clear();
    for (const nodeId of [...watchers.keys()]) {
      stopChiefEvents(nodeId);
    }
  };

  const controller: ElectronChiefController = {
    startChiefEvents,
    stopChiefEvents,
    clearNode,
    isWatching: (nodeId: string): boolean => Boolean(watchers.get(nodeId)?.running),
    dispose,

    async loadChiefState(nodeId: string): Promise<void> {
      if (disposed || !nodeId) return;
      const cur = getChiefState(nodeId);
      if (isHostOffline(nodeId)) {
        return;
      }
      if (!api.chief?.state) {
        markUnsupported(nodeId);
        return;
      }

      const seq = (stateSeqByNode.get(nodeId) ?? 0) + 1;
      stateSeqByNode.set(nodeId, seq);
      const eventSeqAtStart = cur.latestEventSeq;

      if (cur.hydration === "idle") {
        setChiefState(nodeId, { hydration: "loading", error: null });
        emit();
      }

      const res = await safeInvoke(() => api.chief!.state({ nodeId }));
      if (disposed || !hasChiefEntry(nodeId) || stateSeqByNode.get(nodeId) !== seq) {
        return;
      }

      if (isChiefUnsupported(res)) {
        markUnsupported(nodeId);
        return;
      }

      if (isNotConnected(res)) {
        const latest = getChiefState(nodeId);
        const keepReady =
          latest.messages.length > 0 ||
          Boolean(latest.liveTurn) ||
          (Boolean(latest.thread) && latest.latestSeq === 0);
        setChiefState(nodeId, {
          hydration: keepReady ? "ready" : "idle",
          error: null,
        });
        emit();
        return;
      }

      if (!res?.ok || !res.data || !("thread" in res.data)) {
        const latest = getChiefState(nodeId);
        const keepReady =
          latest.messages.length > 0 ||
          Boolean(latest.liveTurn) ||
          (Boolean(latest.thread) && latest.latestSeq === 0);
        setChiefState(nodeId, {
          hydration: keepReady ? "ready" : "error",
          error: formatChiefFailure(res, "加载 Metis 状态失败"),
        });
        emit();
        return;
      }

      const latest = getChiefState(nodeId);
      const eventsArrived = latest.latestEventSeq > eventSeqAtStart;
      const preserveTimelineError =
        latest.hydration === "error" &&
        res.data.latestSeq > 0 &&
        latest.messages.length === 0 &&
        !latest.liveTurn;
      const nextHydration: ChiefNodeState["hydration"] = preserveTimelineError
        ? "error"
        : latest.hydration === "ready" || res.data.latestSeq === 0
          ? "ready"
          : "loading";
      setChiefState(nodeId, {
        supported: true,
        hydration: nextHydration,
        error: preserveTimelineError ? latest.error : null,
        thread: eventsArrived && latest.thread ? latest.thread : res.data.thread,
        status: eventsArrived ? latest.status : res.data.status,
        activeDelegations: eventsArrived
          ? latest.activeDelegations
          : [...res.data.activeDelegations],
        pendingAttentionCount: eventsArrived
          ? latest.pendingAttentionCount
          : res.data.pendingAttentionCount,
        latestSeq: Math.max(latest.latestSeq, res.data.latestSeq),
        ...(res.data.queuedMessages !== undefined &&
        (!eventsArrived || latest.queuedMessages === undefined)
          ? { queuedMessages: res.data.queuedMessages.map((q) => ({ ...q })) }
          : {}),
        ...(res.data.recentRollovers && (!eventsArrived || !latest.recentRollovers)
          ? { recentRollovers: [...res.data.recentRollovers] }
          : {}),
      });
      if (
        res.data.queuedMessages !== undefined &&
        res.data.thread.activeSessionId &&
        (!eventsArrived || latest.queuedMessages === undefined)
      ) {
        const mutable = state as {
          queuedMessagesBySession?: Record<
            string,
            readonly QueuedMessageItem[]
          >;
        };
        if (!mutable.queuedMessagesBySession) {
          mutable.queuedMessagesBySession = {};
        }
        mutable.queuedMessagesBySession[res.data.thread.activeSessionId] =
          res.data.queuedMessages.map((q) => ({ ...q }));
      }
      emit();
      const activeIds = getChiefState(nodeId)
        .activeDelegations.map((d) => d.childSessionId?.trim() ?? "")
        .filter(Boolean);
      if (activeIds.length > 0) {
        opts?.onDelegationDiscovered?.(nodeId, [...new Set(activeIds)]);
      }
    },

    async loadChiefTimeline(
      nodeId: string,
      query?: ChiefTimelineQuery,
    ): Promise<void> {
      if (disposed || !nodeId) return;
      const cur = getChiefState(nodeId);
      if (isHostOffline(nodeId)) {
        return;
      }
      if (!api.chief?.timeline) {
        markUnsupported(nodeId);
        return;
      }

      const isBeforePage =
        query?.beforeSeq !== undefined && query.afterSeq === undefined;
      const isAfterPage =
        query?.afterSeq !== undefined && query.beforeSeq === undefined;
      const eventSeqAtStart = cur.latestEventSeq;
      let requestSeq: number | undefined;
      let beforeRequestSeq: number | undefined;
      if (isBeforePage) {
        beforeRequestSeq = (beforeTimelineSeqByNode.get(nodeId) ?? 0) + 1;
        beforeTimelineSeqByNode.set(nodeId, beforeRequestSeq);
      } else if (!isAfterPage) {
        requestSeq = (timelineSeqByNode.get(nodeId) ?? 0) + 1;
        timelineSeqByNode.set(nodeId, requestSeq);
        if (cur.hydration === "idle" && cur.messages.length === 0) {
          setChiefState(nodeId, { hydration: "loading", error: null });
          emit();
        }
      }

      const res = await safeInvoke(() =>
        api.chief!.timeline({ nodeId, ...(query ?? {}) }),
      );
      if (disposed || !hasChiefEntry(nodeId)) return;
      if (
        requestSeq !== undefined &&
        timelineSeqByNode.get(nodeId) !== requestSeq
      ) {
        return;
      }
      if (
        beforeRequestSeq !== undefined &&
        beforeTimelineSeqByNode.get(nodeId) !== beforeRequestSeq
      ) {
        return;
      }

      if (isChiefUnsupported(res)) {
        markUnsupported(nodeId);
        return;
      }

      if (isNotConnected(res)) {
        const latest = getChiefState(nodeId);
        const keepReady =
          latest.messages.length > 0 ||
          Boolean(latest.liveTurn) ||
          (Boolean(latest.thread) && latest.latestSeq === 0);
        setChiefState(nodeId, {
          hydration: keepReady ? "ready" : "idle",
          error: null,
        });
        emit();
        return;
      }

      if (!res?.ok || !res.data || !("messages" in res.data)) {
        const latest = getChiefState(nodeId);
        const keepReady =
          latest.messages.length > 0 ||
          Boolean(latest.liveTurn) ||
          (Boolean(latest.thread) && latest.latestSeq === 0);
        setChiefState(nodeId, {
          hydration: keepReady ? "ready" : "error",
          error: formatChiefFailure(res, "加载 Metis 对话历史失败"),
        });
        emit();
        return;
      }

      const latest = getChiefState(nodeId);
      const merged = mergeChiefMessages(latest.messages, res.data.messages);
      const eventsArrived = latest.latestEventSeq > eventSeqAtStart;
      const patch: MutableChiefPatch = {
        supported: true,
        hydration: "ready",
        error: null,
        messages: merged.messages,
        latestSeq: Math.max(
          latest.latestSeq,
          res.data.latestSeq,
          merged.maxRealSeq,
        ),
      };

      if (!isAfterPage) {
        const minRealSeq = getMinRealSeq(merged.messages);
        const reachedStart = Number.isFinite(minRealSeq) && minRealSeq <= 1;
        const prevMinRealSeq = getMinRealSeq(latest.messages);
        const respMinRealSeq = getMinRealSeq(res.data.messages);
        const alreadyKnown = hasMoreBeforeKnownByNode.has(nodeId);
        const hasEarlierLoaded =
          Number.isFinite(prevMinRealSeq) &&
          Number.isFinite(respMinRealSeq) &&
          prevMinRealSeq < respMinRealSeq;

        if (reachedStart) {
          patch.hasMoreBefore = false;
          hasMoreBeforeKnownByNode.add(nodeId);
        } else if (
          (alreadyKnown && !latest.hasMoreBefore) ||
          (hasEarlierLoaded && !latest.hasMoreBefore && latest.hydration === "ready")
        ) {
          patch.hasMoreBefore = false;
        } else if (!isBeforePage && alreadyKnown && hasEarlierLoaded) {
          patch.hasMoreBefore = latest.hasMoreBefore;
        } else {
          patch.hasMoreBefore = res.data.hasMoreBefore;
          hasMoreBeforeKnownByNode.add(nodeId);
        }
      }
      if (!isBeforePage && !eventsArrived) {
        patch.status = res.data.status;
        if ("liveTurn" in res.data) {
          patch.liveTurn = res.data.liveTurn ?? null;
        }
      }

      setChiefState(nodeId, patch);
      emit();
    },

    async sendChiefMessage(nodeId, req) {
      if (disposed || !nodeId) {
        return { ok: false, error: "节点不可用" };
      }
      if (!hasSendContent(req)) {
        return { ok: false, error: "请输入消息内容或添加附件" };
      }
      if (isHostOffline(nodeId)) {
        return { ok: false, error: "当前节点离线，无法发送消息" };
      }
      if (!api.chief?.send) {
        return { ok: false, error: "当前节点暂不支持 Metis Chief" };
      }

      const cur = getChiefState(nodeId);
      const eventSeqAtStart = cur.latestEventSeq;
      const idempotencyKey =
        req.idempotencyKey?.trim() ||
        `chief-${now()}-${++optimisticCounter}`;
      const optimisticId = `optimistic-chief-${idempotencyKey}`;
      const optimisticMsg: ChiefMessageDto = {
        seq: -1,
        id: optimisticId,
        threadId: cur.thread?.id ?? "chief",
        kind: "user",
        role: "user",
        backingSessionId: cur.thread?.activeSessionId ?? null,
        backingEventSeq: null,
        turnId: null,
        contentMd: req.text,
        blocks: [],
        meta: {
          optimistic: true,
          idempotencyKey,
          ...(req.viewportHint ? { viewportHint: req.viewportHint } : {}),
        },
        createdAt: new Date(now()).toISOString(),
      };

      const withOptimistic = mergeChiefMessages(cur.messages, [optimisticMsg]);
      setChiefState(nodeId, {
        messages: withOptimistic.messages,
        error: null,
      });
      emit();

      const res = await safeInvoke(() =>
        api.chief!.send({
          nodeId,
          ...req,
          idempotencyKey,
        }),
      );

      if (disposed || !hasChiefEntry(nodeId)) {
        return { ok: false, error: "已关闭连接" };
      }

      if (!res?.ok || !res.data) {
        const latest = getChiefState(nodeId);
        const rolledBack = removeOptimisticMessage(
          latest.messages,
          optimisticId,
          idempotencyKey,
        );
        if (isChiefUnsupported(res)) {
          setChiefState(nodeId, {
            messages: rolledBack,
            supported: false,
            hydration: "ready",
            error: null,
          });
          stopChiefEvents(nodeId);
          emit();
          return { ok: false, error: "当前节点暂不支持 Metis Chief" };
        }
        const error = formatChiefFailure(res, "发送消息失败");
        setChiefState(nodeId, {
          messages: rolledBack,
          error,
        });
        emit();
        return { ok: false, error };
      }

      const latest = getChiefState(nodeId);
      const withoutOptimistic = removeOptimisticMessage(
        latest.messages,
        optimisticId,
        idempotencyKey,
      );
      const merged = mergeChiefMessages(withoutOptimistic, [res.data.message]);
      const nextLatestSeq = Math.max(
        latest.latestSeq,
        merged.maxRealSeq,
        res.data.message.seq,
      );
      const shouldSetRunning =
        !res.data.queued &&
        latest.status === "idle" &&
        latest.latestEventSeq === eventSeqAtStart &&
        latest.latestSeq <= res.data.message.seq;

      let nextQueuedMessages: readonly QueuedMessageItem[] | undefined;
      if (res.data.queued && latest.latestEventSeq === eventSeqAtStart) {
        const curQueued = latest.queuedMessages ?? [];
        const queueItemId =
          res.data.queueItemId?.trim() ||
          `opt-${now()}-${++optimisticCounter}`;
        if (!curQueued.some((item) => item.id === queueItemId)) {
          const addedItem: QueuedMessageItem = {
            id: queueItemId,
            queue: req.mode === "steer" ? "next-step" : "next-turn",
            text: req.text.trim() || "[附件]",
            createdAt: now(),
          };
          nextQueuedMessages = [...curQueued, addedItem];
          const backingSid =
            res.data.message.backingSessionId ??
            latest.thread?.activeSessionId ??
            null;
          if (backingSid) {
            const mutable = state as {
              queuedMessagesBySession?: Record<
                string,
                readonly QueuedMessageItem[]
              >;
            };
            if (!mutable.queuedMessagesBySession) {
              mutable.queuedMessagesBySession = {};
            }
            mutable.queuedMessagesBySession[backingSid] = nextQueuedMessages;
          }
        }
      }

      setChiefState(nodeId, {
        supported: true,
        messages: merged.messages,
        latestSeq: nextLatestSeq,
        error: null,
        ...(nextQueuedMessages !== undefined
          ? { queuedMessages: nextQueuedMessages }
          : {}),
        ...(shouldSetRunning ? { status: "running" as const } : {}),
      });
      emit();
      return { ok: true, message: res.data.message };
    },

    async updateChiefConfig(nodeId, req) {
      if (disposed || !nodeId) {
        return { ok: false, error: "节点不可用" };
      }
      if (!api.chief?.config) {
        return { ok: false, error: "当前节点暂不支持 Metis Chief" };
      }
      const res = await safeInvoke(() => api.chief!.config({ nodeId, ...req }));
      if (disposed || !hasChiefEntry(nodeId)) {
        return { ok: false, error: "已关闭连接" };
      }
      if (!res?.ok || !res.data) {
        if (isChiefUnsupported(res)) {
          markUnsupported(nodeId);
          return { ok: false, error: "当前节点暂不支持 Metis Chief" };
        }
        return { ok: false, error: formatChiefFailure(res, "切换模型配置失败") };
      }
      setChiefState(nodeId, {
        supported: true,
        thread: res.data.thread,
        error: null,
      });
      emit();
      return { ok: true };
    },

    async cancelChief(nodeId, req) {
      if (disposed || !nodeId) {
        return { ok: false, error: "节点不可用" };
      }
      if (!api.chief?.cancel) {
        return { ok: false, error: "当前节点暂不支持 Metis Chief" };
      }
      const res = await safeInvoke(() =>
        api.chief!.cancel({ nodeId, ...(req ?? {}) }),
      );
      if (disposed || !hasChiefEntry(nodeId)) {
        return { ok: false, error: "已关闭连接" };
      }
      if (!res?.ok || !res.data) {
        if (isChiefUnsupported(res)) {
          markUnsupported(nodeId);
          return { ok: false, error: "当前节点暂不支持 Metis Chief" };
        }
        return { ok: false, error: formatChiefFailure(res, "停止执行失败") };
      }
      if (!req?.childSessionId) {
        const latest = getChiefState(nodeId);
        const backingSid = latest.thread?.activeSessionId ?? null;
        if (backingSid && state.queuedMessagesBySession) {
          (
            state as {
              queuedMessagesBySession: Record<
                string,
                readonly QueuedMessageItem[]
              >;
            }
          ).queuedMessagesBySession[backingSid] = [];
        }
        setChiefState(nodeId, { queuedMessages: [] });
        emit();
      }
      return { ok: true };
    },

    async getChiefMemory(nodeId) {
      if (disposed || !nodeId) {
        return { ok: false, error: "节点不可用" };
      }
      if (!api.chief?.memoryGet) {
        return { ok: false, error: "当前节点暂不支持 Metis Chief" };
      }
      const res = await safeInvoke(() => api.chief!.memoryGet({ nodeId }));
      if (disposed || !hasChiefEntry(nodeId)) {
        return { ok: false, error: "已关闭连接" };
      }
      if (isChiefUnsupported(res)) {
        markUnsupported(nodeId);
        return { ok: false, error: "当前节点暂不支持 Metis Chief" };
      }
      if (!res?.ok || !res.data || !("memorySnapshot" in res.data)) {
        return { ok: false, error: formatChiefFailure(res, "读取长期记忆失败") };
      }
      const cur = getChiefState(nodeId);
      if (cur.thread) {
        setChiefState(nodeId, {
          thread: {
            ...cur.thread,
            memorySnapshot: res.data.memorySnapshot,
            memoryUpdatedAt: res.data.memoryUpdatedAt,
            memoryCoveredSeq: res.data.memoryCoveredSeq,
          },
        });
        emit();
      }
      return { ok: true, data: res.data };
    },

    async updateChiefMemory(nodeId, req) {
      if (disposed || !nodeId) {
        return { ok: false, error: "节点不可用" };
      }
      if (!api.chief?.memoryUpdate) {
        return { ok: false, error: "当前节点暂不支持 Metis Chief" };
      }
      const res = await safeInvoke(() =>
        api.chief!.memoryUpdate({ nodeId, ...req }),
      );
      if (disposed || !hasChiefEntry(nodeId)) {
        return { ok: false, error: "已关闭连接" };
      }
      if (!res?.ok || !res.data) {
        if (isChiefUnsupported(res)) {
          markUnsupported(nodeId);
          return { ok: false, error: "当前节点暂不支持 Metis Chief" };
        }
        return { ok: false, error: formatChiefFailure(res, "更新长期记忆失败") };
      }
      const cur = getChiefState(nodeId);
      if (cur.thread) {
        setChiefState(nodeId, {
          thread: {
            ...cur.thread,
            memorySnapshot: res.data.memorySnapshot,
            memoryUpdatedAt: res.data.memoryUpdatedAt,
          },
        });
        emit();
      }
      return { ok: true, data: res.data };
    },

    async rolloverChief(nodeId, req) {
      if (disposed || !nodeId) {
        return { ok: false, error: "节点不可用" };
      }
      if (!api.chief?.rollover) {
        return { ok: false, error: "当前节点暂不支持 Metis Chief" };
      }
      const res = await safeInvoke(() =>
        api.chief!.rollover({ nodeId, ...(req ?? {}) }),
      );
      if (disposed || !hasChiefEntry(nodeId)) {
        return { ok: false, error: "已关闭连接" };
      }
      if (!res?.ok || !res.data) {
        if (isChiefUnsupported(res)) {
          markUnsupported(nodeId);
          return { ok: false, error: "当前节点暂不支持 Metis Chief" };
        }
        return { ok: false, error: formatChiefFailure(res, "衔接新上下文失败") };
      }
      const cur = getChiefState(nodeId);
      setChiefState(nodeId, {
        supported: true,
        thread: res.data.thread,
        recentRollovers: prependRolloverDeduped(
          cur.recentRollovers,
          res.data.rollover,
        ),
        error: null,
      });
      emit();
      return { ok: true };
    },
  };

  return controller;
}
