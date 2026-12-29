import type { WorkStatus } from "../bridge/types";
import { WORK_STATUS_LABEL } from "./work-view-utils";

export type WorkStatusGlyphKind =
  | "dashed-circle"
  | "doc-check"
  | "hollow-circle"
  | "half-ring"
  | "eye"
  | "alert-circle"
  | "filled-check"
  | "swap"
  | "archive";

export const WORK_STATUS_GLYPH: Readonly<
  Record<WorkStatus, WorkStatusGlyphKind>
> = {
  shaping: "dashed-circle",
  plan_review: "doc-check",
  ready: "hollow-circle",
  active: "half-ring",
  review: "eye",
  blocked: "alert-circle",
  done: "filled-check",
  superseded: "swap",
  composted: "archive",
};

export interface WorkStatusMarkProps {
  readonly status: WorkStatus;
  /** Visual diameter in px (defaults to 12). */
  readonly size?: number;
  /**
   * When true (default), renders as decorative (`aria-hidden="true"`) because adjacent
   * text or the parent button already announces the status.
   * When false (or when `label` is provided), renders `role="img"` + `aria-label`.
   */
  readonly decorative?: boolean;
  /** Explicit accessible label override (implies non-decorative). */
  readonly label?: string;
  /** Optional native tooltip. */
  readonly title?: string;
  /** Enable restrained pulse on `active` core (respects prefers-reduced-motion). */
  readonly pulse?: boolean;
  readonly className?: string;
}

function renderStatusSvgBody(status: WorkStatus) {
  switch (status) {
    case "shaping":
      return (
        <circle
          cx="8"
          cy="8"
          r="5.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeDasharray="1.8 3.96"
          strokeLinecap="round"
        />
      );
    case "plan_review":
      return (
        <>
          <rect
            x="2.75"
            y="2.25"
            width="10.5"
            height="11.5"
            rx="2"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinejoin="round"
          />
          <line
            x1="5.2"
            y1="5.5"
            x2="10.8"
            y2="5.5"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
          <path
            d="M5.1 9.5 L7.0 11.2 L10.9 7.6"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      );
    case "ready":
      return (
        <circle
          cx="8"
          cy="8"
          r="5.5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.65"
        />
      );
    case "active":
      return (
        <>
          <circle
            cx="8"
            cy="8"
            r="5.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <path
            className="work-status-active-core"
            d="M8 4.25 A3.75 3.75 0 0 1 8 11.75 Z"
            fill="currentColor"
          />
        </>
      );
    case "review":
      return (
        <>
          <path
            d="M1.6 8 C3.2 5.1 5.4 3.8 8 3.8 C10.6 3.8 12.8 5.1 14.4 8 C12.8 10.9 10.6 12.2 8 12.2 C5.4 12.2 3.2 10.9 1.6 8 Z"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinejoin="round"
          />
          <circle cx="8" cy="8" r="2.1" fill="currentColor" />
        </>
      );
    case "blocked":
      return (
        <>
          <circle
            cx="8"
            cy="8"
            r="5.75"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
          />
          <line
            x1="8"
            y1="4.85"
            x2="8"
            y2="8.45"
            stroke="currentColor"
            strokeWidth="1.65"
            strokeLinecap="round"
          />
          <circle cx="8" cy="10.95" r="0.95" fill="currentColor" />
        </>
      );
    case "done":
      return (
        <path
          fillRule="evenodd"
          clipRule="evenodd"
          d="M8 1.75 A6.25 6.25 0 1 0 8 14.25 A6.25 6.25 0 1 0 8 1.75 Z M5.35 7.55 L7.05 9.25 L10.75 5.25 L11.85 6.25 L7.05 11.45 L4.25 8.65 Z"
          fill="currentColor"
        />
      );
    case "superseded":
      return (
        <path
          d="M3 5.5 H12.5 M10.2 3.2 L12.5 5.5 L10.2 7.8 M13 10.5 H3.5 M5.8 8.2 L3.5 10.5 L5.8 12.8"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.45"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      );
    case "composted":
      return (
        <>
          <rect
            x="2"
            y="2.75"
            width="12"
            height="3"
            rx="0.8"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
          <path
            d="M3.2 5.75 V12.1 C3.2 12.7 3.7 13.2 4.3 13.2 H11.7 C12.3 13.2 12.8 12.7 12.8 12.1 V5.75"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <line
            x1="6.3"
            y1="8.9"
            x2="9.7"
            y2="8.9"
            stroke="currentColor"
            strokeWidth="1.45"
            strokeLinecap="round"
          />
        </>
      );
  }
}

export function WorkStatusMark({
  status,
  size = 12,
  decorative = true,
  label,
  title,
  pulse = true,
  className,
}: WorkStatusMarkProps) {
  const glyph = WORK_STATUS_GLYPH[status];
  const isDecorative = decorative && !label;
  const accessibleLabel = label ?? WORK_STATUS_LABEL[status];
  const pulsingClass = status === "active" && pulse ? " is-pulsing" : "";
  const extraClass = className ? ` ${className}` : "";

  return (
    <span
      className={`work-status-mark status-${status}${pulsingClass}${extraClass}`}
      data-work-status={status}
      data-work-glyph={glyph}
      role={isDecorative ? undefined : "img"}
      aria-label={isDecorative ? undefined : accessibleLabel}
      aria-hidden={isDecorative ? "true" : undefined}
      title={title}
    >
      <svg
        width={size}
        height={size}
        viewBox="0 0 16 16"
        aria-hidden="true"
        focusable="false"
      >
        {renderStatusSvgBody(status)}
      </svg>
    </span>
  );
}
