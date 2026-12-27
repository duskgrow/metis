import {
  useCallback,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react";

export interface SegmentedControlOption<T extends string = string> {
  readonly value: T;
  readonly label: ReactNode;
  readonly icon?: ReactNode;
  readonly badge?: ReactNode;
  readonly dot?: "online" | "working" | "approval" | "unread" | "danger";
  readonly disabled?: boolean;
  readonly title?: string;
  readonly testId?: string;
}

export interface SegmentedControlProps<T extends string = string> {
  readonly value: T;
  readonly options: readonly SegmentedControlOption<T>[];
  readonly onChange: (value: T) => void;
  readonly size?: "xs" | "sm" | "md";
  readonly role?: "tablist" | "radiogroup";
  readonly fullWidth?: boolean;
  readonly disabled?: boolean;
  readonly id?: string;
  readonly className?: string;
  readonly ariaLabel?: string;
  readonly testId?: string;
  readonly "aria-label"?: string;
  readonly "data-testid"?: string;
}

export function SegmentedControl<T extends string = string>({
  value,
  options,
  onChange,
  size = "sm",
  role = "tablist",
  fullWidth = false,
  disabled = false,
  id,
  className,
  ariaLabel,
  testId,
  "aria-label": ariaLabelProp,
  "data-testid": dataTestIdProp,
}: SegmentedControlProps<T>) {
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const resolvedAriaLabel = ariaLabelProp ?? ariaLabel;
  const resolvedTestId = dataTestIdProp ?? testId;
  const itemRole = role === "tablist" ? "tab" : "radio";

  const hasEnabledSelected = options.some(
    (opt) => opt.value === value && !disabled && !opt.disabled,
  );
  const firstEnabledIdx = options.findIndex(
    (opt) => !disabled && !opt.disabled,
  );

  const moveFocusAndSelect = useCallback(
    (targetIdx: number) => {
      const target = options[targetIdx];
      if (!target || disabled || target.disabled) return;
      onChange(target.value);
      btnRefs.current[targetIdx]?.focus();
    },
    [disabled, onChange, options],
  );

  const handleKeyDown = useCallback(
    (idx: number, e: ReactKeyboardEvent<HTMLButtonElement>) => {
      if (disabled || options.length === 0) return;
      if (e.nativeEvent?.isComposing || e.keyCode === 229) return;

      const findStep = (delta: 1 | -1): number => {
        for (let step = 1; step <= options.length; step += 1) {
          const next = (idx + delta * step + options.length) % options.length;
          if (!options[next]?.disabled) return next;
        }
        return -1;
      };

      if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        e.preventDefault();
        const next = findStep(1);
        if (next >= 0) moveFocusAndSelect(next);
      } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        e.preventDefault();
        const prev = findStep(-1);
        if (prev >= 0) moveFocusAndSelect(prev);
      } else if (e.key === "Home") {
        e.preventDefault();
        const first = options.findIndex((opt) => !opt.disabled);
        if (first >= 0) moveFocusAndSelect(first);
      } else if (e.key === "End") {
        e.preventDefault();
        for (let i = options.length - 1; i >= 0; i -= 1) {
          if (!options[i]?.disabled) {
            moveFocusAndSelect(i);
            break;
          }
        }
      }
    },
    [disabled, moveFocusAndSelect, options],
  );

  return (
    <div
      id={id}
      role={role}
      aria-label={resolvedAriaLabel}
      data-testid={resolvedTestId}
      className={`metis-segmented metis-segmented-${size}${
        fullWidth ? " is-full-width" : ""
      }${disabled ? " is-disabled" : ""}${className ? ` ${className}` : ""}`}
    >
      {options.map((opt, idx) => {
        const isSelected = opt.value === value;
        const isItemDisabled = disabled || Boolean(opt.disabled);
        const tabIndex = isItemDisabled
          ? -1
          : hasEnabledSelected
            ? isSelected
              ? 0
              : -1
            : idx === firstEnabledIdx
              ? 0
              : -1;

        return (
          <button
            key={opt.value}
            ref={(el) => {
              btnRefs.current[idx] = el;
            }}
            type="button"
            role={itemRole}
            aria-selected={role === "tablist" ? isSelected : undefined}
            aria-checked={role === "radiogroup" ? isSelected : undefined}
            tabIndex={tabIndex}
            disabled={isItemDisabled}
            title={opt.title}
            data-value={opt.value}
            data-testid={opt.testId}
            className={`metis-segmented-btn${isSelected ? " is-active" : ""}`}
            onClick={() => {
              if (!isItemDisabled && !isSelected) {
                onChange(opt.value);
              }
            }}
            onKeyDown={(e) => handleKeyDown(idx, e)}
          >
            {opt.icon && (
              <span className="metis-segmented-icon" aria-hidden="true">
                {opt.icon}
              </span>
            )}
            <span className="metis-segmented-label">{opt.label}</span>
            {opt.badge !== undefined && (
              <span className="metis-segmented-badge tnum">{opt.badge}</span>
            )}
            {opt.dot && (
              <span
                className={`metis-segmented-dot is-dot-${opt.dot}`}
                aria-hidden="true"
              />
            )}
          </button>
        );
      })}
    </div>
  );
}
