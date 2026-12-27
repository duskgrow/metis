import {
  formatQuotaWindowLabel,
  getQuotaMeterRemainingPercent,
  matchQuotaPoolForModel,
  type MatchedQuotaPool,
} from "@metis/client-core/quota-selectors";
import type {
  ProviderQuotaSnapshot,
  QuotaMeter,
  QuotaPool,
} from "@metis/protocol/runtime";

export { formatQuotaWindowLabel, getQuotaMeterRemainingPercent };

export type QuotaSlotMode =
  | "loading"
  | "ready"
  | "warning"
  | "danger"
  | "unavailable"
  | "informational"
  | "error"
  | "auth_required";

export interface QuotaSlotPresentation {
  readonly mode: QuotaSlotMode;
  readonly matched?: MatchedQuotaPool;
  readonly label: string;
  readonly countdown: string | null;
  readonly ringPercent: number | undefined;
  readonly shedClass: string;
  readonly stale: boolean;
  readonly orderedPools: readonly QuotaPool[];
  readonly isExhausted: boolean;
}

export function isSafeHttpsUrl(raw?: string): boolean {
  if (!raw?.trim()) return false;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function formatCompactCount(n: number): string {
  if (!Number.isFinite(n)) return "—";
  if (Math.abs(n) >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (Math.abs(n) >= 10_000) {
    return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 10) / 10);
}

function formatPercentCompact(pct: number): string {
  const clamped = Math.max(0, Math.min(100, pct));
  if (clamped > 0 && clamped < 1) return "<1%";
  return `${Math.round(clamped)}%`;
}

export function formatResetCountdown(
  resetsAt?: string,
  nowMs: number = Date.now(),
  style: "compact" | "popover" = "compact",
): string | null {
  if (!resetsAt?.trim()) return null;
  const targetMs = Date.parse(resetsAt.trim());
  if (!Number.isFinite(targetMs)) return null;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return null;

  const totalMin = Math.floor(diffMs / 60_000);
  let core: string;
  if (totalMin < 1) {
    core = "<1m";
  } else if (totalMin < 60) {
    core = `${totalMin}m`;
  } else if (totalMin < 24 * 60) {
    const hrs = Math.floor(totalMin / 60);
    const mins = totalMin % 60;
    if (mins === 0) {
      core = `${hrs}h`;
    } else {
      core = style === "compact" ? `${hrs}h${mins}m` : `${hrs}h ${mins}m`;
    }
  } else {
    const days = Math.floor(totalMin / (24 * 60));
    const hrs = Math.floor((totalMin % (24 * 60)) / 60);
    if (hrs === 0) {
      core = `${days}d`;
    } else {
      core = style === "compact" ? `${days}d${hrs}h` : `${days}d ${hrs}h`;
    }
  }

  return style === "popover" ? `${core} 后重置` : core;
}

export function formatFreshnessAge(
  timestampMs: number | undefined,
  nowMs: number = Date.now(),
): string {
  if (timestampMs === undefined || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return "刚刚";
  }
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 10) return "刚刚";
  if (diffSec < 60) return `${diffSec}秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}小时前`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}天前`;
}

export function formatMeterRemainingForBar(
  meter: QuotaMeter | undefined,
  pool: QuotaPool | undefined,
): { readonly text: string; readonly pct: number | undefined; readonly available: boolean } {
  if (meter && meter.status !== "unavailable") {
    const pct = getQuotaMeterRemainingPercent(meter);
    if (pct !== undefined) {
      return { text: formatPercentCompact(pct), pct, available: true };
    }
    if (
      typeof meter.remainingAmount === "number" &&
      Number.isFinite(meter.remainingAmount)
    ) {
      const remStr = formatCompactCount(meter.remainingAmount);
      if (
        typeof meter.limitAmount === "number" &&
        Number.isFinite(meter.limitAmount) &&
        meter.limitAmount > 0
      ) {
        return {
          text: `${remStr}/${formatCompactCount(meter.limitAmount)}`,
          pct: undefined,
          available: true,
        };
      }
      return { text: remStr, pct: undefined, available: true };
    }
    if (meter.status === "exceeded") {
      return { text: "0%", pct: 0, available: true };
    }
  }
  if (pool?.state === "exhausted") {
    return { text: "0%", pct: 0, available: true };
  }
  return { text: "不可用", pct: undefined, available: false };
}

export function formatMeterRemainingForPopover(meter: QuotaMeter): {
  readonly text: string;
  readonly pct: number | undefined;
  readonly unavailable: boolean;
  readonly barTone: "normal" | "warning" | "danger" | null;
} {
  if (meter.status === "unavailable") {
    return { text: "不可用", pct: undefined, unavailable: true, barTone: null };
  }
  const pct = getQuotaMeterRemainingPercent(meter);
  if (pct !== undefined) {
    const barTone: "normal" | "warning" | "danger" =
      meter.status === "exceeded" || pct <= 5
        ? "danger"
        : meter.status === "warning" || pct <= 20
          ? "warning"
          : "normal";
    return {
      text: formatPercentCompact(pct),
      pct,
      unavailable: false,
      barTone,
    };
  }
  if (
    typeof meter.remainingAmount === "number" &&
    Number.isFinite(meter.remainingAmount)
  ) {
    const unitSuffix = meter.unit ? ` ${meter.unit}` : "";
    const remStr = formatCompactCount(meter.remainingAmount);
    if (
      typeof meter.limitAmount === "number" &&
      Number.isFinite(meter.limitAmount) &&
      meter.limitAmount > 0
    ) {
      return {
        text: `${remStr} / ${formatCompactCount(meter.limitAmount)}${unitSuffix}`,
        pct: undefined,
        unavailable: false,
        barTone: null,
      };
    }
    return {
      text: `剩余 ${remStr}${unitSuffix}`,
      pct: undefined,
      unavailable: false,
      barTone: null,
    };
  }
  if (meter.status === "exceeded") {
    return { text: "0%", pct: 0, unavailable: false, barTone: "danger" };
  }
  return { text: "不可用", pct: undefined, unavailable: true, barTone: null };
}

function compactInformationalLabel(
  snapshot: ProviderQuotaSnapshot,
  pool?: QuotaPool,
): string {
  const haystack = [
    snapshot.tier?.name ?? "",
    pool?.label ?? "",
    pool?.description ?? "",
  ].join(" ");
  if (/\bbyok\b/i.test(haystack)) return "BYOK";
  if (/\bpayg\b|pay[\s-]*as[\s-]*you[\s-]*go/i.test(haystack)) return "PAYG";
  if (/\bteam\b/i.test(haystack)) return "Team";
  const tierName = snapshot.tier?.name?.trim();
  if (tierName && tierName.length <= 12) return tierName;
  const poolLabel = pool?.label?.trim();
  if (poolLabel && poolLabel.length <= 12) return poolLabel;
  return "按量";
}

function orderPoolsWithMatchedFirst(
  pools: readonly QuotaPool[],
  matchedPoolId?: string,
): readonly QuotaPool[] {
  if (!matchedPoolId || pools.length <= 1) return pools;
  const idx = pools.findIndex((p) => p.poolId === matchedPoolId);
  if (idx <= 0) return pools;
  return [pools[idx]!, ...pools.slice(0, idx), ...pools.slice(idx + 1)];
}

export function resolveQuotaSlotPresentation(
  snapshot: ProviderQuotaSnapshot,
  modelId: string | undefined,
  opts: { readonly hostOffline: boolean; readonly nowMs?: number },
): QuotaSlotPresentation {
  const nowMs = opts.nowMs ?? Date.now();
  const stale = opts.hostOffline || snapshot.status === "degraded";
  const matched = matchQuotaPoolForModel(snapshot, modelId);
  const orderedPools = orderPoolsWithMatchedFirst(
    snapshot.pools,
    matched?.pool.poolId,
  );

  if (snapshot.refreshing && snapshot.pools.length === 0) {
    return {
      mode: "loading",
      matched,
      label: "配额",
      countdown: null,
      ringPercent: undefined,
      shedClass: "sb-shed-2",
      stale,
      orderedPools,
      isExhausted: false,
    };
  }

  if (snapshot.status === "auth_required") {
    return {
      mode: "auth_required",
      matched,
      label: "需登录",
      countdown: null,
      ringPercent: undefined,
      shedClass: "",
      stale,
      orderedPools,
      isExhausted: false,
    };
  }

  if (snapshot.pools.length === 0) {
    if (snapshot.status === "ineligible") {
      return {
        mode: "informational",
        matched,
        label: compactInformationalLabel(snapshot),
        countdown: null,
        ringPercent: undefined,
        shedClass: "sb-shed-2",
        stale,
        orderedPools,
        isExhausted: false,
      };
    }
    if (
      snapshot.status === "degraded" ||
      Boolean(snapshot.errorCode) ||
      Boolean(snapshot.errorMessage)
    ) {
      return {
        mode: "error",
        matched,
        label: "配额异常",
        countdown: null,
        ringPercent: undefined,
        shedClass: "",
        stale,
        orderedPools,
        isExhausted: false,
      };
    }
    return {
      mode: "unavailable",
      matched,
      label: "不可用",
      countdown: null,
      ringPercent: undefined,
      shedClass: "sb-shed-2",
      stale,
      orderedPools,
      isExhausted: false,
    };
  }

  if (matched?.severity === "info") {
    return {
      mode: "informational",
      matched,
      label: compactInformationalLabel(snapshot, matched.pool),
      countdown: null,
      ringPercent: undefined,
      shedClass: "sb-shed-2",
      stale,
      orderedPools,
      isExhausted: false,
    };
  }

  const formatted = formatMeterRemainingForBar(
    matched?.primaryMeter,
    matched?.pool,
  );

  if (matched?.severity === "danger") {
    const isExhausted =
      matched.pool.state === "exhausted" ||
      matched.primaryMeter?.status === "exceeded" ||
      formatted.pct === 0;
    return {
      mode: "danger",
      matched,
      label: formatted.text,
      countdown: formatResetCountdown(
        matched.primaryMeter?.resetsAt,
        nowMs,
        "compact",
      ),
      ringPercent: formatted.pct,
      shedClass: "",
      stale,
      orderedPools,
      isExhausted,
    };
  }

  if (matched?.severity === "warning") {
    return {
      mode: "warning",
      matched,
      label: formatted.text,
      countdown: formatResetCountdown(
        matched.primaryMeter?.resetsAt,
        nowMs,
        "compact",
      ),
      ringPercent: formatted.pct,
      shedClass: "",
      stale,
      orderedPools,
      isExhausted: false,
    };
  }

  if (matched?.severity === "unavailable" || !formatted.available) {
    return {
      mode: "unavailable",
      matched,
      label: "不可用",
      countdown: null,
      ringPercent: undefined,
      shedClass: "sb-shed-2",
      stale,
      orderedPools,
      isExhausted: false,
    };
  }

  return {
    mode: "ready",
    matched,
    label: formatted.text,
    countdown: null,
    ringPercent: formatted.pct,
    shedClass: "sb-shed-2",
    stale,
    orderedPools,
    isExhausted: false,
  };
}

export type QuotaPopoverKeyAction = "close" | "refresh" | "noop";

export interface QuotaPopoverKeyInput {
  readonly key: string;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  readonly repeat?: boolean;
}

export function hasMeasurableQuotaCache(
  snapshot: ProviderQuotaSnapshot,
): boolean {
  for (const pool of snapshot.pools) {
    if (pool.informational) continue;
    if (pool.state === "exhausted") return true;
    for (const meter of pool.meters) {
      if (meter.status === "unavailable") continue;
      if (
        getQuotaMeterRemainingPercent(meter) !== undefined ||
        (typeof meter.remainingAmount === "number" &&
          Number.isFinite(meter.remainingAmount)) ||
        meter.status === "exceeded"
      ) {
        return true;
      }
    }
  }
  return false;
}

export function isQuotaModeUrgent(mode: QuotaSlotMode): boolean {
  return (
    mode === "danger" ||
    mode === "warning" ||
    mode === "auth_required" ||
    mode === "error"
  );
}

const QUOTA_MODE_PRIORITY: Readonly<Record<QuotaSlotMode, number>> = {
  danger: 0,
  auth_required: 1,
  warning: 2,
  error: 3,
  ready: 4,
  informational: 5,
  unavailable: 6,
  loading: 7,
};

export function resolveHighestUrgencyQuotaMode(
  modes: readonly QuotaSlotMode[],
): QuotaSlotMode {
  if (modes.length === 0) return "unavailable";
  let best = modes[0]!;
  for (let i = 1; i < modes.length; i += 1) {
    const candidate = modes[i]!;
    if (QUOTA_MODE_PRIORITY[candidate] < QUOTA_MODE_PRIORITY[best]) {
      best = candidate;
    }
  }
  return best;
}

export function resolveQuotaPopoverKeyAction(
  event: QuotaPopoverKeyInput,
  ctx: { readonly isEditableTarget: boolean; readonly canRefresh: boolean },
): QuotaPopoverKeyAction {
  if (event.isComposing || event.keyCode === 229) return "noop";
  if (event.key === "Escape") return "close";
  if (
    (event.key === "r" || event.key === "R") &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.repeat &&
    !ctx.isEditableTarget &&
    ctx.canRefresh
  ) {
    return "refresh";
  }
  return "noop";
}
