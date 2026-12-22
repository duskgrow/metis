import { useEffect, useRef, useState } from "react";
import { nextElapsedTickDelayMs } from "./turn-timer-utils";

export type LiveElapsedCadence = "second" | "tenth";

export interface UseLiveElapsedMsOptions {
  /** Whether the timer is actively ticking. When false, stops ticking immediately. */
  readonly active: boolean;
  /** Authoritative epoch ms when the active run started (valid positive finite number). */
  readonly startedAtMs?: number;
  /**
   * Settled duration in ms:
   * - When `active === false`: returned directly when finite and non-negative.
   * - When `active === true` and `startedAtMs` is missing: used as the base accumulated
   *   duration added to the mount-stable fallback timer (`base + (now - fallbackOrigin)`).
   */
  readonly settledMs?: number;
  /** Optional minimum elapsed ms floor while active (e.g. server watermark `through - since`). */
  readonly minElapsedMs?: number;
  /** Tick cadence: `'second'` aligns to 1s boundary from origin; `'tenth'` ticks at 100ms boundaries. */
  readonly cadence?: LiveElapsedCadence;
  /** Injectable wall-clock function for deterministic tests (defaults to `Date.now`). */
  readonly now?: () => number;
}

function isValidPositiveEpochMs(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isValidNonNegativeMs(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function nextTenthTickDelayMs(nowMs: number, originMs: number): number {
  if (!Number.isFinite(nowMs) || !Number.isFinite(originMs)) return 100;
  const elapsed = nowMs - originMs;
  if (elapsed < 0) return 100;
  const rem = elapsed % 100;
  return 100 - rem || 100;
}

/**
 * Pure elapsed computation backing `useLiveElapsedMs` (exported for deterministic unit tests).
 */
export function computeLiveElapsedMs(options: {
  readonly active: boolean;
  readonly startedAtMs?: number;
  readonly settledMs?: number;
  readonly minElapsedMs?: number;
  readonly fallbackOriginMs?: number | null;
  readonly nowMs: number;
}): number {
  const {
    active,
    startedAtMs,
    settledMs,
    minElapsedMs,
    fallbackOriginMs,
    nowMs,
  } = options;
  const hasStart = isValidPositiveEpochMs(startedAtMs);
  const floorMs = isValidNonNegativeMs(minElapsedMs) ? minElapsedMs : 0;

  if (!active) {
    if (isValidNonNegativeMs(settledMs)) {
      return Math.round(settledMs);
    }
    if (floorMs > 0) {
      return Math.round(floorMs);
    }
    return 0;
  }

  if (hasStart) {
    const live = Math.max(0, nowMs - startedAtMs);
    return Math.round(Math.max(floorMs, live));
  }

  const baseSettled = isValidNonNegativeMs(settledMs) ? settledMs : 0;
  const origin = isValidPositiveEpochMs(fallbackOriginMs ?? undefined)
    ? (fallbackOriginMs as number)
    : nowMs;
  const live = baseSettled + Math.max(0, nowMs - origin);
  return Math.round(Math.max(floorMs, live));
}

/**
 * Unified live elapsed-time hook shared across subagent, control room, and streaming tool surfaces.
 *
 * - When `active` is true with a valid positive `startedAtMs`, computes `Math.max(0, now() - startedAtMs)`
 *   immediately on mount and ticks at the requested cadence without resetting on unrelated re-renders.
 * - When `active` is false, stops ticking immediately and returns `settledMs` (or `0`).
 * - When `active` is true without `startedAtMs`, falls back to a mount/activation-stable `fallbackOriginRef`
 *   plus `settledMs`, never resetting on unrelated prop updates.
 */
export function useLiveElapsedMs({
  active,
  startedAtMs,
  settledMs,
  minElapsedMs,
  cadence = "second",
  now = Date.now,
}: UseLiveElapsedMsOptions): number {
  const [, setTick] = useState(0);
  const nowRef = useRef(now);
  nowRef.current = now;

  const hasValidStart = isValidPositiveEpochMs(startedAtMs);
  const fallbackOriginRef = useRef<number | null>(null);

  if (active && !hasValidStart) {
    if (fallbackOriginRef.current === null) {
      fallbackOriginRef.current = now();
    }
  } else if (!active && fallbackOriginRef.current !== null) {
    fallbackOriginRef.current = null;
  }

  const effectiveOriginMs = hasValidStart
    ? startedAtMs
    : fallbackOriginRef.current;

  useEffect(() => {
    if (!active || effectiveOriginMs === null || effectiveOriginMs === undefined) {
      return;
    }
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const schedule = () => {
      const current = nowRef.current();
      const delay =
        cadence === "tenth"
          ? nextTenthTickDelayMs(current, effectiveOriginMs)
          : nextElapsedTickDelayMs(current, effectiveOriginMs);
      timer = setTimeout(() => {
        if (!alive) return;
        setTick((n) => n + 1);
        schedule();
      }, delay);
    };

    schedule();
    return () => {
      alive = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [active, effectiveOriginMs, cadence]);

  return computeLiveElapsedMs({
    active,
    startedAtMs,
    settledMs,
    minElapsedMs,
    fallbackOriginMs: fallbackOriginRef.current,
    nowMs: active ? now() : 0,
  });
}
