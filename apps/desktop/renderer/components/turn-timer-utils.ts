import type { MessageItem } from "../bridge/types";

export interface FormatElapsedOptions {
  /**
   * When true, format for a live ticking timer (`0s`, `1s`, `12s`, `1m 5s`, `1h 2m`).
   * When false/omitted, format for a completed turn (sub-second positive durations display `<1s`).
   */
  readonly live?: boolean;
}

/**
 * Calm whole-second duration formatter for conversation turn footers and live timers.
 */
export function formatElapsed(
  ms: number,
  opts?: FormatElapsedOptions,
): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "0s";
  }
  if (!opts?.live && ms < 1000) {
    return "<1s";
  }
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) {
    return `${totalSec}s`;
  }
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) {
    return remSec > 0 ? `${totalMin}m ${remSec}s` : `${totalMin}m`;
  }
  const hours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
}

/**
 * Compute delay in milliseconds until the next whole-second boundary relative to `originMs`.
 * Keeps live elapsed timers aligned to 1-second boundaries without 0.1s jitter.
 */
export function nextElapsedTickDelayMs(
  nowMs: number,
  originMs: number,
): number {
  if (!Number.isFinite(nowMs) || !Number.isFinite(originMs)) return 1000;
  const elapsed = nowMs - originMs;
  if (elapsed < 0) return 1000;
  const rem = elapsed % 1000;
  return 1000 - rem || 1000;
}

/**
 * Identify the index of the currently active (in-progress) assistant turn, or -1 if none.
 *
 * Guards against two false positives:
 * 1. An already-completed assistant message (`elapsedMs !== undefined && !m.streaming`)
 *    is never reopened as active just because the session became busy again.
 * 2. A non-receipt `systemContext` message (e.g. "子代理通知") arriving after a completed
 *    turn acts as a turn boundary so earlier assistant turns are never marked active.
 */
export function resolveActiveAssistantIndex(
  messages: readonly MessageItem[],
  isSessionBusy: boolean,
): number {
  if (!isSessionBusy) return -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.receipt) continue;
    if (m.systemContext || m.compaction) return -1;
    if (m.role === "user") return -1;
    if (m.role === "assistant") {
      if (m.elapsedMs !== undefined && !m.streaming) return -1;
      return i;
    }
  }
  return -1;
}
