import { useEffect, useRef } from "react";
import type {
  HostStatus,
  RendererBridge,
  WorkStreamEventDto,
} from "../bridge/types";

/** Exponential backoff schedule (ms) for transient Work stream transport errors. */
export const WORK_STREAM_BACKOFF_MS: readonly number[] = [
  500,
  1_000,
  2_000,
  5_000,
  15_000,
];

export const DEFAULT_WORK_STREAM_COALESCE_MS = 150;
export const DEFAULT_WORK_STREAM_WAIT_MS = 25_000;
export const DEFAULT_WORK_STREAM_MIN_EMPTY_POLL_MS = 250;

export interface WorkStreamTimers {
  readonly setTimeout: (
    fn: () => void,
    ms: number,
  ) => ReturnType<typeof setTimeout>;
  readonly clearTimeout: (id: ReturnType<typeof setTimeout>) => void;
}

export interface WorkStreamBatchMeta {
  readonly hostId: string;
  readonly latestStreamSeq: number;
  readonly resyncRequired: boolean;
}

export interface UseWorkStreamOptions {
  readonly hostId: string | null | undefined;
  readonly hostStatus?: HostStatus | null;
  readonly bridge: Pick<RendererBridge, "getWorkStream"> | null | undefined;
  readonly enabled?: boolean;
  readonly onEvents: (
    batch: readonly WorkStreamEventDto[],
    meta: WorkStreamBatchMeta,
  ) => void;
  readonly coalesceMs?: number;
  readonly waitMs?: number;
  readonly projectKey?: string;
  readonly limit?: number;
  /** Minimum interval (ms) after an instantaneous empty poll to avoid tight CPU spin on mock/degraded hosts. */
  readonly minEmptyPollIntervalMs?: number;
  /** Injectable timers for deterministic coalescing & backoff tests. */
  readonly timers?: WorkStreamTimers;
  /** Injectable cancellable sleep for deterministic backoff tests. */
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Injectable clock for deterministic empty-poll throttling tests. */
  readonly now?: () => number;
}

export interface WorkStreamLoopHandle {
  readonly stop: () => void;
  readonly done: Promise<void>;
}

const DEFAULT_TIMERS: WorkStreamTimers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id),
};

function createDefaultSleep(
  timers: WorkStreamTimers,
): (ms: number, signal: AbortSignal) => Promise<void> {
  return (ms: number, signal: AbortSignal): Promise<void> => {
    if (signal.aborted || ms <= 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const onAbort = (): void => {
        timers.clearTimeout(timer);
        resolve();
      };
      const timer = timers.setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      if (typeof timer === "object" && timer !== null && "unref" in timer) {
        (timer as { unref?: () => void }).unref?.();
      }
      signal.addEventListener("abort", onAbort, { once: true });
    });
  };
}

function isUnsupportedWorkStreamCode(code: string | undefined): boolean {
  return (
    code === "WORK_UNSUPPORTED" ||
    code === "UNSUPPORTED" ||
    code === "UNSUPPORTED_METHOD"
  );
}

/**
 * Computes the exponential backoff delay (ms) for a 0-based consecutive error attempt.
 */
export function computeWorkStreamBackoffMs(attempt: number): number {
  const idx = Math.max(
    0,
    Math.min(
      Math.trunc(Number.isFinite(attempt) ? attempt : 0),
      WORK_STREAM_BACKOFF_MS.length - 1,
    ),
  );
  return WORK_STREAM_BACKOFF_MS[idx] ?? 15_000;
}

/**
 * Starts a host-scoped long-poll Work event stream loop with:
 * - AbortController cancellation (zero stale callback leaks)
 * - Immediate stop on `{ supported: false }` / offline / disabled
 * - Leading-window coalescing over `coalesceMs` (default 150ms)
 * - Exponential backoff (`500ms -> 1s -> 2s -> 5s -> 15s`) on transient errors
 */
export function startWorkStreamLoop(
  options: UseWorkStreamOptions,
): WorkStreamLoopHandle {
  const trimmedHostId = options.hostId?.trim() ?? "";
  const enabled = options.enabled !== false;
  const getWorkStream = options.bridge?.getWorkStream;

  if (
    !enabled ||
    !trimmedHostId ||
    options.hostStatus === "offline" ||
    typeof getWorkStream !== "function"
  ) {
    return {
      stop: () => {},
      done: Promise.resolve(),
    };
  }

  const timers = options.timers ?? DEFAULT_TIMERS;
  const sleep = options.sleep ?? createDefaultSleep(timers);
  const now = options.now ?? (() => Date.now());
  const coalesceMs = Math.max(
    0,
    options.coalesceMs ?? DEFAULT_WORK_STREAM_COALESCE_MS,
  );
  const waitMs = Math.max(0, options.waitMs ?? DEFAULT_WORK_STREAM_WAIT_MS);
  const minEmptyPollIntervalMs = Math.max(
    0,
    options.minEmptyPollIntervalMs ?? DEFAULT_WORK_STREAM_MIN_EMPTY_POLL_MS,
  );
  const projectKey = options.projectKey?.trim() || undefined;
  const limit =
    typeof options.limit === "number" &&
    Number.isFinite(options.limit) &&
    options.limit > 0
      ? Math.trunc(options.limit)
      : undefined;

  const controller = new AbortController();
  const { signal } = controller;

  let pendingEvents: WorkStreamEventDto[] = [];
  let pendingLatestSeq = 0;
  let pendingResync = false;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const clearFlushTimer = (): void => {
    if (flushTimer !== null) {
      timers.clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const flushPending = (): void => {
    clearFlushTimer();
    if (signal.aborted) {
      pendingEvents = [];
      pendingResync = false;
      return;
    }
    if (pendingEvents.length === 0 && !pendingResync) return;
    const batch = pendingEvents;
    const meta: WorkStreamBatchMeta = {
      hostId: trimmedHostId,
      latestStreamSeq: pendingLatestSeq,
      resyncRequired: pendingResync,
    };
    pendingEvents = [];
    pendingResync = false;
    options.onEvents(batch, meta);
  };

  const enqueueEvents = (
    events: readonly WorkStreamEventDto[],
    latestStreamSeq: number,
    resyncRequired: boolean,
  ): void => {
    if (signal.aborted) return;
    if (events.length === 0 && !resyncRequired) return;
    for (const ev of events) {
      pendingEvents.push(ev);
    }
    if (latestStreamSeq > pendingLatestSeq) {
      pendingLatestSeq = latestStreamSeq;
    }
    if (resyncRequired) {
      pendingResync = true;
    }
    if (coalesceMs === 0) {
      flushPending();
      return;
    }
    if (flushTimer === null) {
      flushTimer = timers.setTimeout(flushPending, coalesceMs);
      if (
        typeof flushTimer === "object" &&
        flushTimer !== null &&
        "unref" in flushTimer
      ) {
        (flushTimer as { unref?: () => void }).unref?.();
      }
    }
  };

  const stop = (): void => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
    clearFlushTimer();
    pendingEvents = [];
    pendingResync = false;
  };

  const done = (async (): Promise<void> => {
    let afterSeq = 0;
    let errorAttempt = 0;

    while (!signal.aborted) {
      const startedAt = now();
      try {
        const res = await getWorkStream(trimmedHostId, {
          afterSeq,
          waitMs,
          ...(limit !== undefined ? { limit } : {}),
          ...(projectKey ? { projectKey } : {}),
        });

        if (signal.aborted) break;

        // Legacy node or unsupported stream route: stop immediately with ZERO retries.
        if (
          res.supported === false ||
          (!res.ok && isUnsupportedWorkStreamCode(res.code))
        ) {
          break;
        }

        if (!res.ok || !res.data) {
          const delayMs = computeWorkStreamBackoffMs(errorAttempt);
          errorAttempt += 1;
          await sleep(delayMs, signal);
          continue;
        }

        // Healthy poll succeeded -> reset exponential backoff.
        errorAttempt = 0;

        const { events, latestStreamSeq, resyncRequired } = res.data;
        const normalizedLatest =
          typeof latestStreamSeq === "number" &&
          Number.isFinite(latestStreamSeq) &&
          latestStreamSeq >= 0
            ? Math.trunc(latestStreamSeq)
            : afterSeq;

        let maxEventSeq = afterSeq;
        for (const ev of events) {
          if (
            typeof ev.streamSeq === "number" &&
            Number.isFinite(ev.streamSeq) &&
            ev.streamSeq > maxEventSeq
          ) {
            maxEventSeq = Math.trunc(ev.streamSeq);
          }
        }

        const hitLimit = limit !== undefined && events.length >= limit;
        if (resyncRequired === true) {
          afterSeq = Math.max(afterSeq, normalizedLatest, maxEventSeq);
        } else if (hitLimit && maxEventSeq > afterSeq) {
          afterSeq = maxEventSeq;
        } else {
          afterSeq = Math.max(afterSeq, normalizedLatest, maxEventSeq);
        }

        if (events.length > 0 || resyncRequired === true) {
          enqueueEvents(events, Math.max(normalizedLatest, maxEventSeq), Boolean(resyncRequired));
          continue;
        }

        // Guard against hot-spinning when a mock or degraded node responds empty immediately.
        const elapsed = Math.max(0, now() - startedAt);
        if (minEmptyPollIntervalMs > 0 && elapsed < minEmptyPollIntervalMs) {
          await sleep(minEmptyPollIntervalMs - elapsed, signal);
        }
      } catch {
        if (signal.aborted) break;
        const delayMs = computeWorkStreamBackoffMs(errorAttempt);
        errorAttempt += 1;
        await sleep(delayMs, signal);
      }
    }

    if (signal.aborted) {
      clearFlushTimer();
      pendingEvents = [];
      pendingResync = false;
    }
  })();

  return { stop, done };
}

/**
 * Reusable host-scoped React hook subscribing to `/api/metis/work/stream` via `bridge.getWorkStream`.
 *
 * - Resets cursor (`afterSeq`) and error backoff automatically on host switch or reconnection.
 * - Stops immediately when `enabled === false`, `!hostId`, `hostStatus === "offline"`, or `{ supported: false }`.
 * - Coalesces rapid bursts over `coalesceMs` (default 150ms) before invoking `onEvents`.
 */
export function useWorkStream(options: UseWorkStreamOptions): void {
  const {
    hostId,
    hostStatus,
    bridge,
    enabled = true,
    onEvents,
    coalesceMs = DEFAULT_WORK_STREAM_COALESCE_MS,
    waitMs = DEFAULT_WORK_STREAM_WAIT_MS,
    projectKey,
    limit,
    minEmptyPollIntervalMs = DEFAULT_WORK_STREAM_MIN_EMPTY_POLL_MS,
    timers,
    sleep,
    now,
  } = options;

  const onEventsRef = useRef(onEvents);
  useEffect(() => {
    onEventsRef.current = onEvents;
  }, [onEvents]);

  useEffect(() => {
    const loop = startWorkStreamLoop({
      hostId,
      hostStatus,
      bridge,
      enabled,
      onEvents: (batch, meta) => {
        onEventsRef.current(batch, meta);
      },
      coalesceMs,
      waitMs,
      projectKey,
      limit,
      minEmptyPollIntervalMs,
      timers,
      sleep,
      now,
    });
    return () => {
      loop.stop();
    };
  }, [
    hostId,
    hostStatus,
    bridge,
    enabled,
    coalesceMs,
    waitMs,
    projectKey,
    limit,
    minEmptyPollIntervalMs,
    timers,
    sleep,
    now,
  ]);
}
