import type { HostSessionState, HostSubagentTimingSummary } from '@metis/protocol'

export type SubagentPresentationTone = 'running' | 'waiting' | 'done' | 'error' | 'stopped'

export interface DeriveSubagentPresentationInput {
  /** Canonical session state (`HostSessionState`) or legacy ACP/DSH status string. */
  readonly state?: HostSessionState | string
  readonly archived?: boolean
  readonly stopReason?: string
  readonly errorMessage?: string
  readonly subagentTiming?: HostSubagentTimingSummary
  /** Fallback settled duration (e.g. `lastTelemetry.durationMs` or `telemetry.totalMs`). */
  readonly fallbackDurationMs?: number
  /** Fallback start timestamp when active without `subagentTiming.active`. */
  readonly fallbackStartedAtMs?: number
  /** Injectable wall-clock timestamp in milliseconds (defaults to `Date.now()`). */
  readonly nowMs?: number
}

export interface SubagentPresentation {
  readonly tone: SubagentPresentationTone
  readonly label: string
  readonly isActive: boolean
  readonly elapsedMs: number
}

const WAITING_STATES: ReadonlySet<string> = new Set([
  'approval',
  'question',
  'requires_action',
  'waiting_permission',
  'waiting_for_permission',
  'waiting_elicitation',
  'paused',
])

const RUNNING_STATES: ReadonlySet<string> = new Set([
  'running',
  'active',
  'in_progress',
  'busy',
])

const ERROR_STATES: ReadonlySet<string> = new Set(['error', 'failed'])

const CANCELLED_STOP_REASONS: ReadonlySet<string> = new Set([
  'cancelled',
  'canceled',
  'stopped',
  'killed',
  'aborted',
])

/**
 * Derive canonical subagent status tone, localized label, activity flag, and elapsed
 * duration from unified session/subagent state. Always preserves `'error'` instead of
 * collapsing it into `'done'` / `'idle'`.
 */
export function deriveSubagentPresentation(
  input: DeriveSubagentPresentationInput,
): SubagentPresentation {
  const rawState = input.state?.trim().toLowerCase() ?? ''
  const rawStopReason = input.stopReason?.trim().toLowerCase() ?? ''
  const hasErrorMessage =
    typeof input.errorMessage === 'string' && input.errorMessage.trim().length > 0

  let tone: SubagentPresentationTone
  let label: string
  let isActive: boolean

  if (ERROR_STATES.has(rawState) || rawStopReason === 'error') {
    tone = 'error'
    label = '出错'
    isActive = false
  } else if (!input.archived && WAITING_STATES.has(rawState)) {
    tone = 'waiting'
    label = '等待处理'
    isActive = true
  } else if (!input.archived && RUNNING_STATES.has(rawState)) {
    tone = 'running'
    label = '运行中'
    isActive = true
  } else if (hasErrorMessage && !CANCELLED_STOP_REASONS.has(rawStopReason)) {
    tone = 'error'
    label = '出错'
    isActive = false
  } else if (
    input.archived === true ||
    rawState === 'archived' ||
    CANCELLED_STOP_REASONS.has(rawStopReason) ||
    input.subagentTiming?.lastTurnCompleted === false
  ) {
    tone = 'stopped'
    label = '已停止'
    isActive = false
  } else {
    tone = 'done'
    label = '已完成'
    isActive = false
  }

  const nowMs =
    typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now()
  let elapsedMs = 0
  const timing = input.subagentTiming
  if (timing) {
    const settled = Number.isFinite(timing.settledMs) ? Math.max(0, timing.settledMs) : 0
    if (timing.active && Number.isFinite(timing.active.since)) {
      const through = Number.isFinite(timing.active.through)
        ? timing.active.through
        : timing.active.since
      const end = isActive
        ? Math.max(nowMs, through, timing.active.since)
        : Math.max(through, timing.active.since)
      elapsedMs = Math.round(settled + Math.max(0, end - timing.active.since))
    } else {
      elapsedMs = Math.round(settled)
    }
  } else if (
    typeof input.fallbackDurationMs === 'number' &&
    Number.isFinite(input.fallbackDurationMs) &&
    input.fallbackDurationMs > 0
  ) {
    elapsedMs = Math.round(input.fallbackDurationMs)
  } else if (
    isActive &&
    typeof input.fallbackStartedAtMs === 'number' &&
    Number.isFinite(input.fallbackStartedAtMs)
  ) {
    elapsedMs = Math.max(0, Math.round(nowMs - input.fallbackStartedAtMs))
  }

  return { tone, label, isActive, elapsedMs }
}

export interface FormatDurationMsOptions {
  /**
   * `'compact'` (default): whole-second format (`<1s`, `0s`, `12s`, `1m 5s`, `1h 2m`).
   * `'detailed'`: sub-second precision for tool/step timings (`240ms`, `1.2s`, `1m 5s`, `1h 2m`).
   */
  readonly variant?: 'compact' | 'detailed'
  /**
   * When true with `'compact'`, sub-second positive durations render as `'0s'` instead of `'<1s'`
   * so live ticking timers start calmly at `0s`.
   */
  readonly live?: boolean
}

function trimTrailingDotZero(formatted: string): string {
  return formatted.endsWith('.0') ? formatted.slice(0, -2) : formatted
}

/**
 * Canonical duration formatter shared across Desktop, TUI, and Mobile surfaces.
 */
export function formatDurationMs(ms: number, options?: FormatDurationMsOptions): string {
  const variant = options?.variant ?? 'compact'
  if (!Number.isFinite(ms) || ms <= 0) {
    return variant === 'detailed' ? '0ms' : '0s'
  }

  if (variant === 'detailed') {
    if (ms < 1000) {
      return `${Math.round(ms)}ms`
    }
    if (ms < 10_000) {
      return `${trimTrailingDotZero((ms / 1000).toFixed(1))}s`
    }
    if (ms < 60_000) {
      return `${Math.round(ms / 1000)}s`
    }
    const totalSec = Math.floor(ms / 1000)
    const totalMin = Math.floor(totalSec / 60)
    const remSec = totalSec % 60
    if (totalMin < 60) {
      return remSec > 0 ? `${totalMin}m ${remSec}s` : `${totalMin}m`
    }
    const hours = Math.floor(totalMin / 60)
    const remMin = totalMin % 60
    return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`
  }

  if (!options?.live && ms < 1000) {
    return '<1s'
  }
  const totalSec = Math.floor(ms / 1000)
  if (totalSec < 60) {
    return `${totalSec}s`
  }
  const totalMin = Math.floor(totalSec / 60)
  const remSec = totalSec % 60
  if (totalMin < 60) {
    return remSec > 0 ? `${totalMin}m ${remSec}s` : `${totalMin}m`
  }
  const hours = Math.floor(totalMin / 60)
  const remMin = totalMin % 60
  return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`
}

/**
 * Canonical compact token count formatter (`0`, `850`, `1.2k`, `120k`, `1.5M`).
 */
export function formatCompactTokenCount(n: number | undefined): string {
  if (n == null || !Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) {
    return `${trimTrailingDotZero((n / 1_000_000).toFixed(1))}M`
  }
  if (n >= 1_000) {
    if (n >= 100_000) {
      return `${Math.round(n / 1_000)}k`
    }
    return `${trimTrailingDotZero((n / 1_000).toFixed(1))}k`
  }
  return String(Math.round(n))
}
