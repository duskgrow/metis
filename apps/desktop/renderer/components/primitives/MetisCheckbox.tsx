import { useEffect, useId, useRef, type ReactNode } from "react";

export interface MetisCheckboxProps {
  readonly checked: boolean;
  readonly indeterminate?: boolean;
  readonly onChange: (checked: boolean) => void;
  readonly label?: ReactNode;
  readonly description?: ReactNode;
  readonly disabled?: boolean;
  readonly tone?: "accent" | "danger";
  readonly align?: "center" | "top";
  readonly id?: string;
  readonly name?: string;
  readonly className?: string;
  readonly ariaLabel?: string;
  readonly testId?: string;
  readonly "aria-label"?: string;
  readonly "data-testid"?: string;
}

export function MetisCheckbox({
  checked,
  indeterminate = false,
  onChange,
  label,
  description,
  disabled = false,
  tone = "accent",
  align,
  id,
  name,
  className,
  ariaLabel,
  testId,
  "aria-label": ariaLabelProp,
  "data-testid": dataTestIdProp,
}: MetisCheckboxProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const resolvedAriaLabel = ariaLabelProp ?? ariaLabel;
  const resolvedTestId = dataTestIdProp ?? testId;
  const hasCopy = label !== undefined || description !== undefined;
  const resolvedAlign = align ?? (description !== undefined ? "top" : "center");

  useEffect(() => {
    const el = inputRef.current;
    if (el) {
      el.indeterminate = indeterminate;
    }
  }, [indeterminate]);

  const visualState = indeterminate
    ? "indeterminate"
    : checked
      ? "checked"
      : "unchecked";

  const rootClassName = `metis-checkbox metis-checkbox-tone-${tone} metis-checkbox-align-${resolvedAlign}${
    checked ? " is-checked" : ""
  }${indeterminate ? " is-indeterminate" : ""}${
    disabled ? " is-disabled" : ""
  }${!hasCopy ? " is-bare" : ""}${className ? ` ${className}` : ""}`;

  const boxNode = (
    <span className="metis-checkbox-box" data-state={visualState}>
      <input
        ref={inputRef}
        id={id}
        name={name}
        type="checkbox"
        className="metis-checkbox-input"
        checked={checked}
        disabled={disabled}
        aria-label={resolvedAriaLabel}
        aria-checked={indeterminate ? "mixed" : checked}
        data-testid={resolvedTestId}
        onChange={(e) => {
          if (!disabled) {
            onChange(e.target.checked);
          }
        }}
      />
      <span className="metis-checkbox-indicator" aria-hidden="true">
        {indeterminate ? (
          <svg width="9" height="9" viewBox="0 0 10 10" fill="none">
            <path
              d="M2.2 5H7.8"
              stroke="currentColor"
              strokeWidth="1.9"
              strokeLinecap="round"
            />
          </svg>
        ) : checked ? (
          <svg width="10" height="10" viewBox="0 0 12 12" fill="none">
            <path
              d="M2.4 6.2L4.9 8.7L9.6 3.5"
              stroke="currentColor"
              strokeWidth="1.95"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        ) : null}
      </span>
    </span>
  );

  if (!hasCopy) {
    return <span className={rootClassName}>{boxNode}</span>;
  }

  return (
    <label className={rootClassName}>
      {boxNode}
      <span className="metis-checkbox-copy">
        {label !== undefined && (
          <span className="metis-checkbox-label">{label}</span>
        )}
        {description !== undefined && (
          <span className="metis-checkbox-desc">{description}</span>
        )}
      </span>
    </label>
  );
}

export interface MetisSwitchProps {
  readonly checked: boolean;
  readonly onChange: (checked: boolean) => void;
  readonly label?: ReactNode;
  readonly description?: ReactNode;
  readonly disabled?: boolean;
  readonly size?: "sm" | "md";
  readonly id?: string;
  readonly className?: string;
  readonly ariaLabel?: string;
  readonly testId?: string;
  readonly "aria-label"?: string;
  readonly "data-testid"?: string;
}

export function MetisSwitch({
  checked,
  onChange,
  label,
  description,
  disabled = false,
  size = "md",
  id,
  className,
  ariaLabel,
  testId,
  "aria-label": ariaLabelProp,
  "data-testid": dataTestIdProp,
}: MetisSwitchProps) {
  const autoId = useId();
  const switchId = id ?? autoId;
  const resolvedAriaLabel = ariaLabelProp ?? ariaLabel;
  const resolvedTestId = dataTestIdProp ?? testId;
  const hasCopy = label !== undefined || description !== undefined;

  const control = (
    <button
      id={switchId}
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={resolvedAriaLabel}
      disabled={disabled}
      data-testid={resolvedTestId}
      className={`metis-switch metis-switch-${size}${checked ? " is-checked" : ""}${
        !hasCopy && className ? ` ${className}` : ""
      }`}
      onClick={() => {
        if (!disabled) {
          onChange(!checked);
        }
      }}
    >
      <span className="metis-switch-thumb" aria-hidden="true" />
    </button>
  );

  if (!hasCopy) {
    return control;
  }

  return (
    <div
      className={`metis-switch-field${disabled ? " is-disabled" : ""}${
        className ? ` ${className}` : ""
      }`}
    >
      {control}
      <label className="metis-switch-copy" htmlFor={switchId}>
        {label !== undefined && (
          <span className="metis-switch-label">{label}</span>
        )}
        {description !== undefined && (
          <span className="metis-switch-desc">{description}</span>
        )}
      </label>
    </div>
  );
}
